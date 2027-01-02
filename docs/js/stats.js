const API_BASE = 'https://cook-py-api.casassarnau.workers.dev';
const TURNSTILE_SITE_KEY = '0x4AAAAAAHMvZBho4C7RC0F6';

const STATS_CACHE_KEY = 'recipeStatsCache';
const CLIENT_ID_KEY = 'voteClientId';
const MY_VOTES_KEY = 'recipeMyVotes';
const VOTE_QUEUE_KEY = 'recipeVoteQueue';
const SEEN_VIEWS_KEY = 'recipeSeenViews';
const SEEN_MADES_KEY = 'recipeSeenMades';
const VIEW_QUEUE_KEY = 'recipeViewQueue';
const MADE_QUEUE_KEY = 'recipeMadeQueue';

const STATS_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SYNC_BATCH_SIZE = 100;

const MAX_VOTE_ATTEMPTS = 3;
const VOTE_RETRY_DELAYS = [3000, 10000];

const TURNSTILE_SRC =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

function recipeStats() {
  return {
    recipeStatsMap: {},
    myVotes: {},
    voteQueue: [],

    seenViews: {},
    seenMades: {},
    viewQueue: [],
    madeQueue: [],
    syncInFlight: false,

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
    // INITIALIZATION & CACHE/SYNC
    // --------------------------------------------------

    async loadRecipeStats() {
      this.voteClientId = this.ensureVoteClientId();

      this.myVotes = this.readMyVotes();
      this.voteQueue = this.readVoteQueue();
      this.seenViews = this.readStringMap(SEEN_VIEWS_KEY);
      this.seenMades = this.readStringMap(SEEN_MADES_KEY);
      this.viewQueue = this.readEventQueue(VIEW_QUEUE_KEY);
      this.madeQueue = this.readEventQueue(MADE_QUEUE_KEY);

      const cached = this.readStatsCache();
      const cacheExpired = !cached || Date.now() - cached.fetchedAt >= STATS_TTL_MS;

      if (cached) {
        this.recipeStatsMap = cached.stats;
      }

      if (cacheExpired) {
        await this.syncStatsAndEvents();
      }

      this.processVoteQueue();
    },

    hasUnsyncedEvents() {
      return (
        (Array.isArray(this.viewQueue) && this.viewQueue.length > 0) ||
        (Array.isArray(this.madeQueue) && this.madeQueue.length > 0)
      );
    },

    flushEventsOnExit() {
      if (!this.hasUnsyncedEvents() || this.syncInFlight) return;

      const clientId = this.voteClientId || this.ensureVoteClientId();
      const viewsBatch = this.viewQueue.slice(0, MAX_SYNC_BATCH_SIZE);
      const madesBatch = this.madeQueue.slice(0, MAX_SYNC_BATCH_SIZE);

      if (viewsBatch.length === 0 && madesBatch.length === 0) return;

      const payload = JSON.stringify({
        action: 'sync',
        clientId,
        views: viewsBatch.map(({
          eventId,
          recipeId
        }) => ({
          eventId,
          recipeId
        })),
        mades: madesBatch.map(({
          eventId,
          recipeId
        }) => ({
          eventId,
          recipeId
        })),
      });

      // keepalive stays under browser ~64 KiB body limit; skip if oversized.
      if (new Blob([payload]).size > 60000) return;

      this.syncInFlight = true;

      fetch(`${API_BASE}/api/sync`, {
          method: 'POST',
          keepalive: true,
          headers: {
            'Content-Type': 'application/json'
          },
          body: payload,
        })
        .then(res => (res.ok ? res.json() : null))
        .then(data => {
          if (!data || data.success !== true || !this.isStatsMap(data.stats)) return;

          if (viewsBatch.length > 0) {
            const sentIds = new Set(viewsBatch.map(x => x.eventId));
            this.viewQueue = this.viewQueue.filter(x => !sentIds.has(x.eventId));
            this.writeStorage(VIEW_QUEUE_KEY, JSON.stringify(this.viewQueue));
          }

          if (madesBatch.length > 0) {
            const sentIds = new Set(madesBatch.map(x => x.eventId));
            this.madeQueue = this.madeQueue.filter(x => !sentIds.has(x.eventId));
            this.writeStorage(MADE_QUEUE_KEY, JSON.stringify(this.madeQueue));
          }

          this.recipeStatsMap = data.stats;
          this.writeStatsCache(data.stats, Date.now());
        })
        .catch(() => {
          // Leave queues intact in localStorage so the next load retries.
        })
        .finally(() => {
          this.syncInFlight = false;
        });
    },

    bindExitSyncListeners() {
      if (this._exitSyncBound) return;
      this._exitSyncBound = true;

      const onExit = () => {
        this.flushEventsOnExit();
      };

      window.addEventListener('pagehide', onExit);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') onExit();
      });
    },

    async syncStatsAndEvents() {
      if (this.syncInFlight) return;
      this.syncInFlight = true;

      const clientId = this.voteClientId || this.ensureVoteClientId();
      const viewsBatch = this.viewQueue.slice(0, MAX_SYNC_BATCH_SIZE);
      const madesBatch = this.madeQueue.slice(0, MAX_SYNC_BATCH_SIZE);
      const hasEvents = viewsBatch.length > 0 || madesBatch.length > 0;

      try {
        const res = hasEvents ?
          await fetch(`${API_BASE}/api/sync`, {
            method: 'POST',
            keepalive: true,
            headers: {
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              action: 'sync',
              clientId,
              views: viewsBatch.map(({
                eventId,
                recipeId
              }) => ({
                eventId,
                recipeId
              })),
              mades: madesBatch.map(({
                eventId,
                recipeId
              }) => ({
                eventId,
                recipeId
              })),
            }),
          }) :
          await fetch(`${API_BASE}/api/stats`);

        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const data = await res.json();
        if (!data || data.success !== true || !this.isStatsMap(data.stats)) {
          throw new Error('Invalid stats');
        }

        if (viewsBatch.length > 0) {
          const sentIds = new Set(viewsBatch.map(x => x.eventId));
          this.viewQueue = this.viewQueue.filter(x => !sentIds.has(x.eventId));
          this.writeStorage(VIEW_QUEUE_KEY, JSON.stringify(this.viewQueue));
        }

        if (madesBatch.length > 0) {
          const sentIds = new Set(madesBatch.map(x => x.eventId));
          this.madeQueue = this.madeQueue.filter(x => !sentIds.has(x.eventId));
          this.writeStorage(MADE_QUEUE_KEY, JSON.stringify(this.madeQueue));
        }

        this.recipeStatsMap = data.stats;
        this.writeStatsCache(data.stats, Date.now());
      } catch (err) {
        console.warn('Could not sync recipe stats', err);
      } finally {
        this.syncInFlight = false;
      }
    },

    // Write-once triggers (deduplicated per clientId + recipeId)
    recordRecipeView(recipeId) {
      if (!recipeId || !recipeId.startsWith('recipes/')) return;
      this.voteClientId = this.voteClientId || this.ensureVoteClientId();

      if (this.seenViews[recipeId]) return;

      this.seenViews = {
        ...this.seenViews,
        [recipeId]: Date.now()
      };
      this.writeStorage(SEEN_VIEWS_KEY, JSON.stringify(this.seenViews));

      // Optimistic local counter bump until next 24h sync
      const current = this.recipeStatsMap[recipeId] || this.emptyStats();
      this.applyRecipeStats(recipeId, {
        ...current,
        viewCount: Number(current.viewCount || 0) + 1,
      }, {
        preserveCacheTimestamp: true
      });

      if (!this.viewQueue.some(e => e.recipeId === recipeId)) {
        this.viewQueue.push({
          eventId: crypto.randomUUID(),
          recipeId
        });
        this.writeStorage(VIEW_QUEUE_KEY, JSON.stringify(this.viewQueue));
      }
    },

    recordRecipeMade(recipeId) {
      if (!recipeId || !recipeId.startsWith('recipes/')) return;
      this.voteClientId = this.voteClientId || this.ensureVoteClientId();

      this.persistMyVote(
        recipeId,
        true,
        this.normalizeRating(this.myVotes[recipeId]?.rating)
      );

      if (this.activeRecipePath === recipeId) {
        this.voteMade = true;
        this.committedVote = {
          ...this.committedVote,
          made: true
        };
      }

      if (this.seenMades[recipeId]) return;

      this.seenMades = {
        ...this.seenMades,
        [recipeId]: Date.now()
      };
      this.writeStorage(SEEN_MADES_KEY, JSON.stringify(this.seenMades));

      const current = this.recipeStatsMap[recipeId] || this.emptyStats();
      this.applyRecipeStats(recipeId, {
        ...current,
        madeCount: Number(current.madeCount || 0) + 1,
      }, {
        preserveCacheTimestamp: true
      });

      if (!this.madeQueue.some(e => e.recipeId === recipeId)) {
        this.madeQueue.push({
          eventId: crypto.randomUUID(),
          recipeId
        });
        this.writeStorage(MADE_QUEUE_KEY, JSON.stringify(this.madeQueue));
      }
    },

    // --------------------------------------------------
    // STORAGE
    // --------------------------------------------------

    emptyStats() {
      return {
        madeCount: 0,
        ratingCount: 0,
        averageRating: null,
        viewCount: 0,
        distribution: {
          1: 0,
          2: 0,
          3: 0,
          4: 0,
          5: 0
        },
      };
    },

    readStringMap(key) {
      const parsed = this.readStorageJson(key, {});
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    },

    readEventQueue(key) {
      const parsed = this.readStorageJson(key, []);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        item =>
        item &&
        typeof item.eventId === 'string' &&
        typeof item.recipeId === 'string' &&
        item.recipeId.startsWith('recipes/')
      );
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
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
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
      this.writeStorage(VOTE_QUEUE_KEY, JSON.stringify(this.voteQueue));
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
        stats
      }));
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
      return !!value && typeof value === 'object' && !Array.isArray(value);
    },

    recipeRatingCount(path) {
      const count = Number(this.recipeStatsMap[path]?.ratingCount || 0);
      return Number.isFinite(count) ? count : 0;
    },

    recipeMadeCount(path) {
      const count = Number(this.recipeStatsMap[path]?.madeCount || 0);
      return Number.isFinite(count) ? count : 0;
    },

    recipeViewCount(path) {
      const count = Number(this.recipeStatsMap[path]?.viewCount || 0);
      return Number.isFinite(count) ? count : 0;
    },

    recipeHasStats(path) {
      return true;
    },

    formatAverage(value) {
      const number = Number(value);
      if (!Number.isFinite(number)) return '0.0';
      return (Math.round(number * 10) / 10).toFixed(1);
    },

    formatCompactCount(value) {
      const n = Number(value || 0);
      if (!Number.isFinite(n) || n <= 0) return '0';
      if (n >= 1000000) return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
      if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
      return String(Math.floor(n));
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

    applyRecipeStats(recipeId, stats, options = {}) {
      if (!this.isStatsMap(stats)) return;
      const next = {
        ...this.recipeStatsMap,
        [recipeId]: stats
      };
      this.recipeStatsMap = next;

      const cached = this.readStatsCache();
      const fetchedAt = options.preserveCacheTimestamp && cached?.fetchedAt ?
        cached.fetchedAt :
        Date.now();
      this.writeStatsCache(next, fetchedAt);
    },

    persistMyVote(recipeId, made, rating) {
      const next = {
        ...this.myVotes
      };
      if (made) {
        next[recipeId] = {
          made: true,
          rating: rating || null
        };
      } else {
        delete next[recipeId];
      }
      this.myVotes = next;
      this.writeStorage(MY_VOTES_KEY, JSON.stringify(next));
    },

    fillTemplate(text, vars) {
      return Object.entries(vars).reduce(
        (out, [key, value]) => out.replaceAll(`{${key}}`, String(value)),
        String(text ?? '')
      );
    },

    recipeMadeLabel(path) {
      const count = this.recipeMadeCount(path);
      const key = count === 1 ? 'vote_made_count_one' : 'vote_made_count_other';
      return this.fillTemplate(this.t(key), {
        n: count
      });
    },

    recipeStatsLabel(path) {
      const parts = [];
      const ratings = this.recipeRatingCount(path);
      const made = this.recipeMadeCount(path);
      const views = this.recipeViewCount(path);
      const key = ratings === 1 ? 'vote_average_one' : 'vote_average_other';

      parts.push(
        this.fillTemplate(this.t(key), {
          rating: this.formatAverage(this.recipeStatsMap[path]?.averageRating),
          n: ratings,
        })
      );
      if (made > 0) parts.push(this.recipeMadeLabel(path));
      if (views > 0) parts.push(`${views} views`);
      return parts.join('. ');
    },

    // --------------------------------------------------
    // RECIPE STATE & RATING (unchanged contract)
    // --------------------------------------------------

    currentRecipePath() {
      const name = this.getRecipeName();
      return name ? `recipes/${name}.json` : null;
    },

    loadVoteStateForCurrent() {
      const recipeId = this.currentRecipePath();
      this.activeRecipePath = recipeId || '';

      const mine = recipeId ? this.myVotes[recipeId] : null;
      const pendingVote = recipeId ?
        this.voteQueue.find(item => item.recipeId === recipeId) :
        null;

      const made = pendingVote ? true : !!mine?.made;
      const rating = pendingVote ?
        this.normalizeRating(pendingVote.rating) :
        (made ? this.normalizeRating(mine?.rating) : null);

      this.voteMade = made;
      this.voteRating = rating;
      this.committedVote = {
        made,
        rating
      };

      this.voteNoticeKey = '';
      this.voteNoticeKind = '';
      this.voteStarPreview = 0;

      this.processVoteQueue();
    },

    normalizeRating(value) {
      const number = Number(value);
      if (!Number.isInteger(number) || number < 1 || number > 5) return null;
      return number;
    },

    starLabel(star) {
      return this.fillTemplate(this.t('vote_star'), {
        n: star
      });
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
      if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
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

    rateRecipe(star) {
      const rating = this.normalizeRating(star);
      const recipeId = this.currentRecipePath();
      if (!rating || !recipeId) return;

      this.voteMade = true;
      this.voteRating = rating;
      this.voteStarPreview = 0;
      this.voteNoticeKey = '';
      this.voteNoticeKind = '';

      this.seenMades = {
        ...this.seenMades,
        [recipeId]: this.seenMades[recipeId] || Date.now()
      };
      this.writeStorage(SEEN_MADES_KEY, JSON.stringify(this.seenMades));

      this.persistMyVote(recipeId, true, rating);
      this.queueVote(recipeId, rating);
      this.processVoteQueue();
    },

    queueVote(recipeId, rating) {
      this.voteQueue = this.voteQueue.filter(item => item.recipeId !== recipeId);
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

    async processVoteQueue() {
      if (this.voteQueueProcessing) return;
      this.voteQueueProcessing = true;

      try {
        while (this.voteQueue.length > 0) {
          const item = this.voteQueue[0];
          const wait = item.nextAttemptAt - Date.now();
          if (wait > 0) {
            await new Promise(resolve => setTimeout(resolve, wait));
          }

          const current = this.voteQueue.find(vote => vote.id === item.id);
          if (!current) continue;

          try {
            this.votePending = true;
            const token = await this.requestTurnstileToken();

            const res = await fetch(`${API_BASE}/api/vote`, {
              method: 'POST',
              keepalive: true,
              headers: {
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                action: 'vote',
                recipeId: current.recipeId,
                clientId: this.voteClientId || this.ensureVoteClientId(),
                made: true,
                rating: current.rating,
                turnstileToken: token,
              }),
            });

            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.success !== true || data.error) {
              throw new Error(data.error || `HTTP ${res.status}`);
            }

            if (data.stats) {
              this.applyRecipeStats(current.recipeId, data.stats);
            }

            const confirmedRating = this.normalizeRating(data.rating) || current.rating;
            const newerVoteExists = this.voteQueue.some(
              vote => vote.recipeId === current.recipeId && vote.id !== current.id
            );

            if (!newerVoteExists) {
              this.persistMyVote(current.recipeId, true, confirmedRating);
              if (this.activeRecipePath === current.recipeId) {
                this.voteMade = true;
                this.voteRating = confirmedRating;
                this.committedVote = {
                  made: true,
                  rating: confirmedRating
                };
                this.showVoteSaved();
              }
            }

            this.voteQueue = this.voteQueue.filter(vote => vote.id !== current.id);
            this.saveVoteQueue();
          } catch (err) {
            console.warn('Vote submission failed:', err);
            current.attempts++;

            if (current.attempts >= MAX_VOTE_ATTEMPTS) {
              this.voteQueue = this.voteQueue.filter(vote => vote.id !== current.id);
              this.saveVoteQueue();
              if (this.activeRecipePath === current.recipeId) {
                this.voteNoticeKind = 'error';
                this.voteNoticeKey = 'vote_failed';
              }
              continue;
            }

            current.nextAttemptAt = Date.now() + VOTE_RETRY_DELAYS[current.attempts - 1];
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

    // Turnstile helpers unchanged
    ensureTurnstileContainer() {
      let el = document.getElementById('vote-turnstile');
      if (!el) {
        el = document.createElement('div');
        el.id = 'vote-turnstile';
        el.style.position = 'fixed';
        el.style.bottom = '0';
        el.style.left = '0';
        el.style.zIndex = '-1';
        document.body.appendChild(el);
      }
      return el;
    },

    ensureTurnstileApi() {
      if (window.turnstile) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const started = Date.now();
        const tick = () => {
          if (window.turnstile) {
            window.turnstile.ready ? window.turnstile.ready(resolve) : resolve();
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
          if (this._turnstileWait && this._turnstileWait.finish === finish) {
            this._turnstileWait = null;
          }
          ok ? resolve(value) : reject(value);
        };
        const timer = setTimeout(() => finish(false, this.turnstileError('timeout')), 120000);
        this._turnstileWait = {
          finish
        };

        this.ensureTurnstileApi()
          .then(() => {
            if (settled) return;
            const el = this.ensureTurnstileContainer();
            const callbacks = {
              sitekey: TURNSTILE_SITE_KEY,
              action: 'vote',
              execution: 'execute',
              appearance: 'interaction-only',
              theme: this.darkMode ? 'dark' : 'light',
              language: this.lang === 'cat' ? 'ca' : (this.lang || 'en'),
              callback: token => {
                if (!token || !this._acceptTurnstile) return;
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
              this.turnstileWidgetId = window.turnstile.render(el, callbacks);
            }
            this._acceptTurnstile = true;
            window.turnstile.execute(this.turnstileWidgetId);
          })
          .catch(err => finish(false, err.turnstile ? err : this.turnstileError('load')));
      });
    },

    resetVoteWidget() {
      if (this.turnstileWidgetId == null || !window.turnstile?.reset) return;
      this._acceptTurnstile = false;
      try {
        window.turnstile.reset(this.turnstileWidgetId);
      } catch (err) {
        console.warn('Could not reset verification', err);
      }
    },

    teardownVoteWidget() {
      this.activeRecipePath = '';
      this.voteStarPreview = 0;
    },
  };
}
