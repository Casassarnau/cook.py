const API_BASE = 'https://cook-py-api.casassarnau.workers.dev';
const TURNSTILE_SITE_KEY = '0x4AAAAAAHMvZBho4C7RC0F6';

const STATS_CACHE_KEY = 'recipeStatsCache';
const CLIENT_ID_KEY = 'voteClientId';
const MY_VOTES_KEY = 'recipeMyVotes';
const VOTE_QUEUE_KEY = 'recipeVoteQueue';

const STATS_TTL_MS = 24 * 60 * 60 * 1000;

const MAX_VOTE_ATTEMPTS = 3;
const VOTE_RETRY_DELAYS = [3000, 10000];

const TURNSTILE_SRC =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';


function recipeStats() {
  return {
    recipeStatsMap: {},
    myVotes: {},
    voteQueue: [],

    voteClientId: '',
    activeRecipePath: '',

    voteMade: false,
    voteRating: null,

    committedVote: {
      made: false,
      rating: null,
    },

    votePending: false,
    voteQueueProcessing: false,

    voteNoticeKey: '',
    voteNoticeKind: '',
    voteStarPreview: 0,

    turnstileWidgetId: null,

    // --------------------------------------------------
    // INITIALIZATION
    // --------------------------------------------------

    async loadRecipeStats() {
      this.voteClientId = this.ensureVoteClientId();

      this.myVotes = this.readMyVotes();
      this.voteQueue = this.readVoteQueue();

      const cached = this.readStatsCache();

      if (cached) {
        this.recipeStatsMap = cached.stats;
      }

      if (!cached || Date.now() - cached.fetchedAt >= STATS_TTL_MS) {
        try {
          const res = await fetch(`${API_BASE}/api/stats`);

          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }

          const data = await res.json();

          if (
            !data ||
            data.success !== true ||
            !this.isStatsMap(data.stats)
          ) {
            throw new Error('Invalid stats');
          }

          this.recipeStatsMap = data.stats;

          this.writeStatsCache(data.stats, Date.now());

        } catch (err) {
          console.warn('Could not load recipe stats', err);
        }
      }

      // Resume pending votes.
      this.processVoteQueue();
    },


    // --------------------------------------------------
    // STORAGE
    // --------------------------------------------------

    ensureVoteClientId() {
      const existing = localStorage.getItem(CLIENT_ID_KEY);

      if (
        existing &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(existing)
      ) {
        return existing;
      }

      const id = crypto.randomUUID();

      this.writeStorage(CLIENT_ID_KEY, id);

      return id;
    },


    readMyVotes() {
      const parsed = this.readStorageJson(MY_VOTES_KEY, {});

      return parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) ?
        parsed :
        {};
    },


    readVoteQueue() {
      const parsed = this.readStorageJson(VOTE_QUEUE_KEY, []);

      if (!Array.isArray(parsed)) return [];

      return parsed.filter(item =>
        item &&
        typeof item.recipeId === 'string' &&
        item.made === true &&
        this.normalizeRating(item.rating) !== null &&
        Number.isInteger(item.attempts) &&
        item.attempts >= 0 &&
        item.attempts < MAX_VOTE_ATTEMPTS &&
        typeof item.id === 'string'
      );
    },


    saveVoteQueue() {
      this.writeStorage(
        VOTE_QUEUE_KEY,
        JSON.stringify(this.voteQueue)
      );
    },


    readStatsCache() {
      const parsed = this.readStorageJson(STATS_CACHE_KEY, null);

      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof parsed.fetchedAt !== 'number'
      ) {
        return null;
      }

      if (!this.isStatsMap(parsed.stats)) return null;

      return parsed;
    },


    writeStatsCache(stats, fetchedAt) {
      this.writeStorage(
        STATS_CACHE_KEY,
        JSON.stringify({
          fetchedAt,
          stats,
        })
      );
    },


    writeStorage(key, value) {
      try {
        localStorage.setItem(key, value);
      } catch (err) {
        console.warn('Could not save to localStorage', err);
      }
    },


    readStorageJson(key, fallback) {
      try {
        const raw = localStorage.getItem(key);

        if (!raw) return fallback;

        return JSON.parse(raw);

      } catch {
        return fallback;
      }
    },


    // --------------------------------------------------
    // STATISTICS
    // --------------------------------------------------

    isStatsMap(value) {
      return !!value &&
        typeof value === 'object' &&
        !Array.isArray(value);
    },


    recipeRatingCount(path) {
      const count = Number(
        this.recipeStatsMap[path]?.ratingCount || 0
      );

      return Number.isFinite(count) ? count : 0;
    },


    recipeMadeCount(path) {
      const count = Number(
        this.recipeStatsMap[path]?.madeCount || 0
      );

      return Number.isFinite(count) ? count : 0;
    },


    recipeHasStats(path) {
      return true;
    },


    formatAverage(value) {
      const number = Number(value);

      if (!Number.isFinite(number)) return '0.0';

      return (
        Math.round(number * 10) / 10
      ).toFixed(1);
    },


    popularityScore(path) {
      const n = this.recipeRatingCount(path);

      const avg = Number(
        this.recipeStatsMap[path]?.averageRating
      ) || 0;

      return (avg * n + 3 * 5) / (n + 5);
    },


    sortByPopularity(list) {
      return [...list].sort(
        (a, b) =>
        this.popularityScore(b.path) -
        this.popularityScore(a.path)
      );
    },


    applyRecipeStats(recipeId, stats) {
      if (!this.isStatsMap(stats)) return;

      const next = {
        ...this.recipeStatsMap,
        [recipeId]: stats,
      };

      this.recipeStatsMap = next;

      this.writeStatsCache(next, Date.now());
    },


    persistMyVote(recipeId, made, rating) {
      const next = {
        ...this.myVotes,
      };

      if (made) {
        next[recipeId] = {
          made: true,
          rating: rating || null,
        };
      } else {
        delete next[recipeId];
      }

      this.myVotes = next;

      this.writeStorage(
        MY_VOTES_KEY,
        JSON.stringify(next)
      );
    },


    fillTemplate(text, vars) {
      return Object.entries(vars).reduce(
        (out, [key, value]) =>
        out.replaceAll(`{${key}}`, String(value)),
        String(text ?? '')
      );
    },


    recipeMadeLabel(path) {
      const count = this.recipeMadeCount(path);

      const key = count === 1 ?
        'vote_made_count_one' :
        'vote_made_count_other';

      return this.fillTemplate(this.t(key), {
        n: count,
      });
    },


    recipeStatsLabel(path) {
      const parts = [];

      const ratings = this.recipeRatingCount(path);
      const made = this.recipeMadeCount(path);

      const key = ratings === 1 ?
        'vote_average_one' :
        'vote_average_other';

      parts.push(
        this.fillTemplate(this.t(key), {
          rating: this.formatAverage(
            this.recipeStatsMap[path]?.averageRating
          ),
          n: ratings,
        })
      );

      if (made > 0) {
        parts.push(this.recipeMadeLabel(path));
      }

      return parts.join('. ');
    },


    // --------------------------------------------------
    // RECIPE STATE
    // --------------------------------------------------

    currentRecipePath() {
      const name = this.getRecipeName();

      return name ?
        `recipes/${name}.json` :
        null;
    },


    loadVoteStateForCurrent() {
      const recipeId = this.currentRecipePath();

      this.activeRecipePath = recipeId || '';

      const mine = recipeId ?
        this.myVotes[recipeId] :
        null;

      const pendingVote = recipeId ?
        this.voteQueue.find(
          item => item.recipeId === recipeId
        ) :
        null;

      const made = pendingVote ?
        true :
        !!mine?.made;

      const rating = pendingVote ?
        this.normalizeRating(pendingVote.rating) :
        (
          made ?
          this.normalizeRating(mine?.rating) :
          null
        );

      this.voteMade = made;
      this.voteRating = rating;

      this.committedVote = {
        made,
        rating,
      };

      this.voteNoticeKey = '';
      this.voteNoticeKind = '';
      this.voteStarPreview = 0;

      // Resume any queued votes.
      this.processVoteQueue();
    },


    // --------------------------------------------------
    // RATING
    // --------------------------------------------------

    normalizeRating(value) {
      const number = Number(value);

      if (
        !Number.isInteger(number) ||
        number < 1 ||
        number > 5
      ) {
        return null;
      }

      return number;
    },


    starLabel(star) {
      return this.fillTemplate(
        this.t('vote_star'), {
          n: star,
        }
      );
    },


    starTabIndex(star) {
      return Number(star) === (this.voteRating || 1) ?
        0 :
        -1;
    },


    starIsOn(star) {
      const active =
        this.voteStarPreview ||
        this.voteRating ||
        0;

      return Number(star) <= active;
    },


    previewStar(star) {
      if (this.votePending) return;

      if (
        !window.matchMedia(
          '(hover: hover) and (pointer: fine)'
        ).matches
      ) {
        return;
      }

      this.voteStarPreview = Number(star);
    },


    clearStarPreview() {
      this.voteStarPreview = 0;
    },


    focusStar(star) {
      this.$nextTick(() => {
        document
          .getElementById(`vote-star-${star}`)
          ?.focus();
      });
    },


    moveStar(star, delta) {
      const next = Math.min(
        5,
        Math.max(1, Number(star) + delta)
      );

      this.focusStar(next);
      this.rateRecipe(next);
    },


    onStarKeydown(event, star) {
      if (
        event.key === 'ArrowLeft' ||
        event.key === 'ArrowDown'
      ) {
        event.preventDefault();
        this.moveStar(star, -1);

      } else if (
        event.key === 'ArrowRight' ||
        event.key === 'ArrowUp'
      ) {
        event.preventDefault();
        this.moveStar(star, 1);

      } else if (event.key === 'Home') {
        event.preventDefault();
        this.focusStar(1);
        this.rateRecipe(1);

      } else if (event.key === 'End') {
        event.preventDefault();
        this.focusStar(5);
        this.rateRecipe(5);
      }
    },


    // --------------------------------------------------
    // OPTIMISTIC VOTING
    // --------------------------------------------------

    rateRecipe(star) {
      const rating = this.normalizeRating(star);

      const recipeId = this.currentRecipePath();

      if (!rating || !recipeId) return;

      // Update the UI immediately.
      this.voteMade = true;
      this.voteRating = rating;

      this.voteStarPreview = 0;

      this.voteNoticeKey = '';
      this.voteNoticeKind = '';

      // Save locally immediately.
      this.persistMyVote(recipeId, true, rating);

      // Queue the vote.
      this.queueVote(recipeId, rating);

      // Submit in the background.
      this.processVoteQueue();
    },


    queueVote(recipeId, rating) {
      // Replace any older queued rating for this recipe.
      this.voteQueue = this.voteQueue.filter(
        item => item.recipeId !== recipeId
      );

      this.voteQueue.push({
        id: crypto.randomUUID(),
        recipeId,
        made: true,
        rating,
        attempts: 0,
        nextAttemptAt: Date.now(),
      });

      this.saveVoteQueue();
    },


    // --------------------------------------------------
    // BACKGROUND VOTE PROCESSING
    // --------------------------------------------------

    async processVoteQueue() {
      if (this.voteQueueProcessing) return;

      this.voteQueueProcessing = true;

      try {
        while (this.voteQueue.length > 0) {

          const item = this.voteQueue[0];

          // Wait until the next retry.
          const wait = item.nextAttemptAt - Date.now();

          if (wait > 0) {
            await new Promise(resolve =>
              setTimeout(resolve, wait)
            );
          }

          // The queue may have changed while waiting.
          const current = this.voteQueue.find(
            vote => vote.id === item.id
          );

          if (!current) continue;

          try {
            this.votePending = true;

            // Get a fresh Turnstile token.
            const token = await this.requestTurnstileToken();

            const res = await fetch(
              `${API_BASE}/api/vote`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  action: 'vote',
                  recipeId: current.recipeId,
                  clientId: this.voteClientId ||
                    this.ensureVoteClientId(),
                  made: true,
                  rating: current.rating,
                  turnstileToken: token,
                }),
              }
            );

            const data = await res.json().catch(
              () => ({})
            );

            if (
              !res.ok ||
              data.success !== true ||
              data.error
            ) {
              throw new Error(
                data.error || `HTTP ${res.status}`
              );
            }

            // Server confirmed the vote.
            if (data.stats) {
              this.applyRecipeStats(
                current.recipeId,
                data.stats
              );
            }

            const confirmedRating =
              this.normalizeRating(data.rating) ||
              current.rating;

            // Only update local state if this is
            // still the latest queued rating.
            const newerVoteExists = this.voteQueue.some(
              vote =>
              vote.recipeId === current.recipeId &&
              vote.id !== current.id
            );

            if (!newerVoteExists) {
              this.persistMyVote(
                current.recipeId,
                true,
                confirmedRating
              );

              if (
                this.activeRecipePath === current.recipeId
              ) {
                this.voteMade = true;
                this.voteRating = confirmedRating;

                this.committedVote = {
                  made: true,
                  rating: confirmedRating,
                };

                this.showVoteSaved();
              }
            }

            // Remove only the successfully submitted item.
            this.voteQueue = this.voteQueue.filter(
              vote => vote.id !== current.id
            );

            this.saveVoteQueue();

          } catch (err) {
            console.warn(
              'Vote submission failed:',
              err
            );

            current.attempts++;

            if (
              current.attempts >= MAX_VOTE_ATTEMPTS
            ) {
              // Maximum attempts reached.
              this.voteQueue = this.voteQueue.filter(
                vote => vote.id !== current.id
              );

              this.saveVoteQueue();

              if (
                this.activeRecipePath === current.recipeId
              ) {
                this.voteNoticeKind = 'error';
                this.voteNoticeKey = 'vote_failed';
              }

              continue;
            }

            // Schedule another attempt.
            current.nextAttemptAt =
              Date.now() +
              VOTE_RETRY_DELAYS[current.attempts - 1];

            this.saveVoteQueue();
          } finally {
            this.votePending = false;
            this.resetVoteWidget();
          }
        }

      } finally {
        this.voteQueueProcessing = false;
        this.votePending = false;
      }
    },


    // --------------------------------------------------
    // NOTIFICATIONS
    // --------------------------------------------------

    showVoteSaved() {
      this.voteNoticeKind = 'success';
      this.voteNoticeKey = 'vote_saved';

      clearTimeout(this._voteNoticeTimer);

      this._voteNoticeTimer = setTimeout(() => {
        if (this.voteNoticeKind === 'success') {
          this.voteNoticeKey = '';
          this.voteNoticeKind = '';
        }
      }, 2500);
    },


    // --------------------------------------------------
    // TURNSTILE
    // --------------------------------------------------

    ensureTurnstileApi() {
      if (window.turnstile) {
        return Promise.resolve();
      }

      return new Promise((resolve, reject) => {
        const started = Date.now();

        const tick = () => {
          if (window.turnstile) {
            if (window.turnstile.ready) {
              window.turnstile.ready(resolve);
            } else {
              resolve();
            }

            return;
          }

          if (Date.now() - started > 15000) {
            reject(this.turnstileError('load'));
            return;
          }

          setTimeout(tick, 50);
        };

        if (
          !document.querySelector(
            `script[src="${TURNSTILE_SRC}"]`
          )
        ) {
          const script = document.createElement('script');

          script.src = TURNSTILE_SRC;
          script.async = true;

          script.onerror = () =>
            reject(this.turnstileError('load'));

          document.head.appendChild(script);
        }

        tick();
      });
    },


    turnstileError(reason) {
      const error = new Error(
        reason || 'turnstile'
      );

      error.turnstile = true;

      return error;
    },


    requestTurnstileToken() {
      return new Promise((resolve, reject) => {
        let settled = false;

        const finish = (ok, value) => {
          if (settled) return;

          settled = true;

          clearTimeout(timer);

          if (
            this._turnstileWait &&
            this._turnstileWait.finish === finish
          ) {
            this._turnstileWait = null;
          }

          if (ok) {
            resolve(value);
          } else {
            reject(value);
          }
        };

        const timer = setTimeout(() => {
          finish(
            false,
            this.turnstileError('timeout')
          );
        }, 120000);

        this._turnstileWait = {
          finish,
        };

        this.ensureTurnstileApi()
          .then(() => {
            if (settled) return;

            const el = document.getElementById(
              'vote-turnstile'
            );

            if (!el || !window.turnstile) {
              finish(
                false,
                this.turnstileError('missing')
              );

              return;
            }

            const callbacks = {
              sitekey: TURNSTILE_SITE_KEY,

              action: 'vote',

              execution: 'execute',

              appearance: 'interaction-only',

              theme: this.darkMode ?
                'dark' :
                'light',

              language: this.lang === 'cat' ?
                'ca' :
                (this.lang || 'en'),

              callback: token => {
                if (!this._acceptTurnstile || !token) {
                  return;
                }

                this._acceptTurnstile = false;

                finish(true, token);
              },

              'error-callback': () => {
                if (!this._acceptTurnstile) {
                  return true;
                }

                this._acceptTurnstile = false;

                finish(
                  false,
                  this.turnstileError('error')
                );

                return true;
              },

              'expired-callback': () => {
                if (!this._acceptTurnstile) return;

                this._acceptTurnstile = false;

                finish(
                  false,
                  this.turnstileError('expired')
                );
              },

              'timeout-callback': () => {
                if (!this._acceptTurnstile) return;

                this._acceptTurnstile = false;

                finish(
                  false,
                  this.turnstileError('timeout')
                );
              },
            };

            if (this.turnstileWidgetId == null) {
              this.turnstileWidgetId =
                window.turnstile.render(
                  el,
                  callbacks
                );
            }

            this._acceptTurnstile = true;

            window.turnstile.execute(
              this.turnstileWidgetId
            );
          })
          .catch(err => {
            finish(
              false,
              err.turnstile ?
              err :
              this.turnstileError('load')
            );
          });
      });
    },


    resetVoteWidget() {
      if (
        this.turnstileWidgetId == null ||
        !window.turnstile?.reset
      ) {
        return;
      }

      this._acceptTurnstile = false;

      try {
        window.turnstile.reset(
          this.turnstileWidgetId
        );
      } catch (err) {
        console.warn(
          'Could not reset verification',
          err
        );
      }
    },


    // --------------------------------------------------
    // CLEANUP
    // --------------------------------------------------

    teardownVoteWidget() {
      // Do not cancel pending votes.
      // Do not clear the persistent queue.
      // Do not invalidate an active submission.

      this.activeRecipePath = '';

      this.voteStarPreview = 0;
    },
  };
}
