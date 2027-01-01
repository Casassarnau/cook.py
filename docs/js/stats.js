const API_BASE = 'https://cook-py-api.casassarnau.workers.dev';
const TURNSTILE_SITE_KEY = '0x4AAAAAAHMvZBho4C7RC0F6';
const STATS_CACHE_KEY = 'recipeStatsCache';
const CLIENT_ID_KEY = 'voteClientId';
const MY_VOTES_KEY = 'recipeMyVotes';
const STATS_TTL_MS = 24 * 60 * 60 * 1000;
const TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

function recipeStats() {
  return {
    recipeStatsMap: {},
    myVotes: {},
    voteClientId: '',
    activeRecipePath: '',

    voteMade: false,
    voteRating: null,

    committedVote: {
      made: false,
      rating: null,
    },

    votePending: false,
    voteNoticeKey: '',
    voteNoticeKind: '',
    voteStarPreview: 0,
    turnstileWidgetId: null,

    async loadRecipeStats() {
      this.voteClientId = this.ensureVoteClientId();
      this.myVotes = this.readMyVotes();

      const cached = this.readStatsCache();

      if (cached) this.recipeStatsMap = cached.stats;

      if (cached && Date.now() - cached.fetchedAt < STATS_TTL_MS) return;

      try {
        const res = await fetch(`${API_BASE}/api/stats`);

        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const data = await res.json();

        if (!data || data.success !== true || !this.isStatsMap(data.stats)) {
          throw new Error('invalid stats');
        }

        this.recipeStatsMap = data.stats;
        this.writeStatsCache(data.stats, Date.now());

      } catch (err) {
        console.warn('Could not load recipe stats', err);
      }
    },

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

      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ?
        parsed :
        {};
    },

    readStatsCache() {
      const parsed = this.readStorageJson(STATS_CACHE_KEY, null);

      if (!parsed || typeof parsed !== 'object' || typeof parsed.fetchedAt !== 'number') {
        return null;
      }

      if (!this.isStatsMap(parsed.stats)) return null;

      return parsed;
    },

    writeStatsCache(stats, fetchedAt) {
      this.writeStorage(STATS_CACHE_KEY, JSON.stringify({
        fetchedAt,
        stats,
      }));
    },

    popularityScore(path) {
      const n = this.recipeRatingCount(path);
      const avg = Number(this.recipeStatsMap[path]?.averageRating) || 0;

      return (avg * n + 3 * 5) / (n + 5);
    },

    sortByPopularity(list) {
      return [...list].sort(
        (a, b) => this.popularityScore(b.path) - this.popularityScore(a.path)
      );
    },

    applyRecipeStats(recipeId, stats) {
      const next = {
        ...this.recipeStatsMap,
      };

      if (this.isStatsMap(stats)) {
        next[recipeId] = stats;
      } else {
        delete next[recipeId];
      }

      this.recipeStatsMap = next;

      const cached = this.readStatsCache();

      this.writeStatsCache(
        next,
        cached ? cached.fetchedAt : Date.now()
      );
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

      this.writeStorage(MY_VOTES_KEY, JSON.stringify(next));
    },

    isStatsMap(value) {
      return !!value && typeof value === 'object' && !Array.isArray(value);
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

    writeStorage(key, value) {
      try {
        localStorage.setItem(key, value);
      } catch (err) {
        console.warn('Could not save to localStorage', err);
      }
    },

    recipeRatingCount(path) {
      const count = Number(this.recipeStatsMap[path]?.ratingCount || 0);

      return Number.isFinite(count) ? count : 0;
    },

    recipeMadeCount(path) {
      const count = Number(this.recipeStatsMap[path]?.madeCount || 0);

      return Number.isFinite(count) ? count : 0;
    },

    // Only show recipes that have actual ratings.
    recipeHasStats(path) {
      return this.recipeRatingCount(path) > 0;
    },

    formatAverage(value) {
      const number = Number(value);

      if (!Number.isFinite(number)) return '';

      const rounded = Math.round(number * 10) / 10;

      return Number.isInteger(rounded) ?
        String(rounded) :
        rounded.toFixed(1);
    },

    fillTemplate(text, vars) {
      return Object.entries(vars).reduce(
        (out, [key, value]) => out.replaceAll(`{${key}}`, String(value)),
        String(text ?? '')
      );
    },

    // Rating-only accessibility label.
    recipeStatsLabel(path) {
      const ratings = this.recipeRatingCount(path);

      if (ratings <= 0) return '';

      const key = ratings === 1 ?
        'vote_average_one' :
        'vote_average_other';

      return this.fillTemplate(this.t(key), {
        rating: this.formatAverage(
          this.recipeStatsMap[path]?.averageRating
        ),
        n: ratings,
      });
    },

    starLabel(star) {
      return this.fillTemplate(this.t('vote_star'), {
        n: star,
      });
    },

    normalizeRating(value) {
      const number = Number(value);

      if (!Number.isInteger(number) || number < 1 || number > 5) {
        return null;
      }

      return number;
    },

    loadVoteStateForCurrent() {
      const recipeId = this.currentRecipePath();

      this.activeRecipePath = recipeId || '';

      const mine = recipeId ? this.myVotes[recipeId] : null;

      const made = !!mine?.made;

      const rating = made ?
        this.normalizeRating(mine?.rating) :
        null;

      this.voteMade = made;
      this.voteRating = rating;

      this.committedVote = {
        made,
        rating,
      };

      this._voteDesired = {
        made,
        rating,
      };

      this.voteNoticeKey = '';
      this.voteNoticeKind = '';
      this.voteStarPreview = 0;
      this.votePending = false;
    },

    currentRecipePath() {
      const name = this.getRecipeName();

      return name ? `recipes/${name}.json` : null;
    },

    toggleMade() {
      if (this.votePending) return;

      if (this.voteMade) {
        this.scheduleVote(false, null, true);
      } else {
        this.scheduleVote(true, null, false);
      }
    },

    rateRecipe(star) {
      if (this.votePending) return;

      // Rating automatically marks the recipe as made internally.
      this.scheduleVote(true, star, false);
    },

    scheduleVote(made, rating, immediate) {
      const normalized = made ?
        this.normalizeRating(rating) :
        null;

      this.voteMade = !!made;
      this.voteRating = normalized;
      this.voteStarPreview = 0;

      this._voteDesired = {
        made: this.voteMade,
        rating: normalized,
      };

      clearTimeout(this._voteDebounce);

      const previous = this.committedVote || {};

      const unchanged = !!previous.made === this.voteMade &&
        (previous.rating || null) === normalized;

      if (unchanged) return;

      this.voteNoticeKey = '';
      this.voteNoticeKind = '';

      const delay = immediate ?
        0 :
        (this.voteMade && !normalized ? 600 : 280);

      this._voteDebounce = setTimeout(() => {
        this._voteDebounce = null;
        this.flushScheduledVote();
      }, delay);
    },

    async flushScheduledVote() {
      if (this.votePending) return;

      const recipeId = this.currentRecipePath();
      const desired = this._voteDesired;

      if (!recipeId || !desired) return;

      const sent = {
        made: !!desired.made,
        rating: desired.made ?
          this.normalizeRating(desired.rating) :
          null,
      };

      const previous = {
        made: !!this.committedVote?.made,
        rating: this.committedVote?.made ?
          this.normalizeRating(this.committedVote.rating) :
          null,
      };

      if (
        sent.made === previous.made &&
        sent.rating === previous.rating
      ) {
        return;
      }

      const gen = this._voteSeq || 0;

      this.votePending = true;
      this.voteNoticeKey = '';
      this.voteNoticeKind = '';

      try {
        const token = await this.requestTurnstileToken();

        if ((this._voteSeq || 0) !== gen) return;

        const payload = {
          action: 'vote',
          recipeId,
          clientId: this.voteClientId || this.ensureVoteClientId(),
          made: sent.made,
          turnstileToken: token,
        };

        if (sent.made && sent.rating) {
          payload.rating = sent.rating;
        }

        const res = await fetch(`${API_BASE}/api/vote`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        });

        let data = {};

        try {
          data = await res.json();
        } catch {
          data = {};
        }

        if (res.status === 429) {
          const error = new Error('rate limited');
          error.rateLimited = true;
          throw error;
        }

        if (
          !res.ok ||
          data.success === false ||
          (data.error && data.success !== true)
        ) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }

        if (data.stats) {
          this.applyRecipeStats(recipeId, data.stats);
        }

        const made = typeof data.made === 'boolean' ?
          data.made :
          sent.made;

        const rating = made ?
          (this.normalizeRating(data.rating) || sent.rating) :
          null;

        this.persistMyVote(recipeId, made, rating);

        if ((this._voteSeq || 0) !== gen) return;

        this.committedVote = {
          made,
          rating,
        };

        this.voteMade = made;
        this.voteRating = rating;

        this._voteDesired = {
          made,
          rating,
        };

        this.showVoteSaved();

      } catch (err) {
        if ((this._voteSeq || 0) !== gen || err?.silent) return;

        this.voteMade = previous.made;
        this.voteRating = previous.rating;

        this.committedVote = previous;

        this._voteDesired = {
          ...previous,
        };

        this.voteNoticeKind = 'error';

        this.voteNoticeKey = err?.rateLimited ?
          'vote_rate_limited' :
          (err?.turnstile ?
            'vote_challenge_failed' :
            'vote_failed');

      } finally {
        if ((this._voteSeq || 0) === gen) {
          this.votePending = false;
          this.resetVoteWidget();
        }
      }
    },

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

    starTabIndex(star) {
      return Number(star) === (this.voteRating || 1) ? 0 : -1;
    },

    starIsOn(star) {
      const active = this.voteStarPreview || this.voteRating || 0;

      return Number(star) <= active;
    },

    previewStar(star) {
      if (this.votePending) return;

      if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
        return;
      }

      this.voteStarPreview = Number(star);
    },

    clearStarPreview() {
      this.voteStarPreview = 0;
    },

    focusStar(star) {
      this.$nextTick(() => {
        document.getElementById(`vote-star-${star}`)?.focus();
      });
    },

    moveStar(star, delta) {
      const next = Math.min(5, Math.max(1, Number(star) + delta));

      this.focusStar(next);
      this.rateRecipe(next);
    },

    onStarKeydown(event, star) {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
        event.preventDefault();
        this.moveStar(star, -1);

      } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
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

    ensureTurnstileApi() {
      if (window.turnstile) return Promise.resolve();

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

        if (!document.querySelector(`script[src="${TURNSTILE_SRC}"]`)) {
          const script = document.createElement('script');

          script.src = TURNSTILE_SRC;
          script.async = true;

          script.onerror = () => reject(this.turnstileError('load'));

          document.head.appendChild(script);
        }

        tick();
      });
    },

    turnstileError(reason) {
      const error = new Error(reason || 'turnstile');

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

          if (ok) resolve(value);
          else reject(value);
        };

        const timer = setTimeout(
          () => finish(false, this.turnstileError('timeout')),
          120000
        );

        this._turnstileWait = {
          finish,
        };

        this.ensureTurnstileApi().then(() => {
          if (settled) return;

          const el = document.getElementById('vote-turnstile');

          if (!el || !window.turnstile) {
            finish(false, this.turnstileError('missing'));
            return;
          }

          const callbacks = {
            sitekey: TURNSTILE_SITE_KEY,
            action: 'vote',
            execution: 'execute',
            appearance: 'interaction-only',
            theme: this.darkMode ? 'dark' : 'light',
            language: this.lang === 'cat' ?
              'ca' :
              (this.lang || 'en'),

            callback: (token) => {
              if (!this._acceptTurnstile || !token) return;

              this._acceptTurnstile = false;

              finish(true, token);
            },

            'error-callback': () => {
              if (!this._acceptTurnstile) return true;

              this._acceptTurnstile = false;

              finish(false, this.turnstileError('error'));

              return true;
            },

            'expired-callback': () => {
              if (!this._acceptTurnstile) return;

              this._acceptTurnstile = false;

              finish(false, this.turnstileError('expired'));
            },

            'timeout-callback': () => {
              if (!this._acceptTurnstile) return;

              this._acceptTurnstile = false;

              finish(false, this.turnstileError('timeout'));
            },
          };

          if (this.turnstileWidgetId == null) {
            this.turnstileWidgetId = window.turnstile.render(
              el,
              callbacks
            );
          }

          this._acceptTurnstile = true;

          window.turnstile.execute(this.turnstileWidgetId);

        }).catch((err) => {
          finish(
            false,
            err.turnstile ? err : this.turnstileError('load')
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
        window.turnstile.reset(this.turnstileWidgetId);
      } catch (err) {
        console.warn('Could not reset verification', err);
      }
    },

    teardownVoteWidget() {
      this._voteSeq = (this._voteSeq || 0) + 1;

      clearTimeout(this._voteDebounce);
      this._voteDebounce = null;

      clearTimeout(this._voteNoticeTimer);
      this._voteNoticeTimer = null;

      this._acceptTurnstile = false;

      if (this._turnstileWait) {
        const wait = this._turnstileWait;

        this._turnstileWait = null;

        const error = new Error('left');

        error.silent = true;

        wait.finish(false, error);
      }

      if (
        this.turnstileWidgetId != null &&
        window.turnstile?.remove
      ) {
        try {
          window.turnstile.remove(this.turnstileWidgetId);
        } catch (err) {
          console.warn('Could not remove verification', err);
        }
      }

      this.turnstileWidgetId = null;

      this.votePending = false;
      this.voteNoticeKey = '';
      this.voteNoticeKind = '';
      this.voteStarPreview = 0;
      this.activeRecipePath = '';
    },


  };
}
