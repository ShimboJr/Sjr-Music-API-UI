/* =====================================================
   SJr Music – app.js
   Fetches data from the SJr Music API and handles
   search / filter / card-display logic.
   ===================================================== */

/* ── Build version — update this on every deploy ─────
   Matches the SJR_BUILD_VERSION in sw.js.
   Visible in the browser console to confirm which
   version Vercel is currently serving.               */
const SJR_BUILD_VERSION = '2026-12-15-v8-playback-stability';
console.log('SJrMusic Build:', SJR_BUILD_VERSION);

/* Canonical brand emblem used across cover-art fallbacks, Media Session, and toasts */
const BRAND_LOGO_ICON = 'icons/sjr-logo-icon.svg?v=4';
const BRAND_ART_FALLBACK_HTML = `<div class="card-art-fallback"><img src="${BRAND_LOGO_ICON}" alt="SJr Music" class="card-art-fallback-logo" loading="lazy" /></div>`;

const API_URL = 'https://sjr-music-api-gold.vercel.app/music';

/* CORS proxies — only used as fallback if direct fetch fails */
const CORS_PROXIES = [
  url => `https://corsproxy.io/?${encodeURIComponent(url)}`,
  url => `https://api.allorigins.win/get?url=${encodeURIComponent(url)}`,
];

/* ── DOM references ─────────────────────────────── */
const searchTitleEl = document.getElementById('searchTitle');
const searchArtistEl = document.getElementById('searchArtist');
const searchAlbumEl = document.getElementById('searchAlbum');
const searchBtn = document.getElementById('searchBtn');
const clearBtn = document.getElementById('clearBtn');
const retryBtn = document.getElementById('retryBtn');

const loadingState = document.getElementById('loadingState');
const errorState = document.getElementById('errorState');
const emptyState = document.getElementById('emptyState');
const resultsWrapper = document.getElementById('resultsWrapper');
const resultsGrid = document.getElementById('resultsGrid');
const statusBar = document.getElementById('statusBar');
const statusText = document.getElementById('statusText');
const resultCount = document.getElementById('resultCount');

/* ── Recently Released DOM refs ───────────────── */
const recentSection = document.getElementById('recentSection');
const recentGrid = document.getElementById('recentGrid');
const recentFilterInput = document.getElementById('recentFilterInput');
const recentFilterClear = document.getElementById('recentFilterClear');
const recentFilterWrap = document.getElementById('recentFilterWrap');
const recentCountBar = document.getElementById('recentCountBar');
const recentEmptyState = document.getElementById('recentEmptyState');
const recentBody = document.getElementById('recentBody');
const recentToggleBtn = document.getElementById('recentToggleBtn');
const recentChevronIcon = document.getElementById('recentChevronIcon');
const recentTeaser = document.getElementById('recentTeaser');


/* ── State ─────────────────────────────────────── */
let allSongs = [];
let recentSongs = []; /* last 20 entries from allSongs */

/* Active tag filters: fields not covered by the main search inputs */
let tagFilter = { category: '', genre: '', released: '' };

/**
 * Global registry of every live <audio> node across BOTH sections.
 * Using a Set so duplicate registrations are harmless.
 * Stale (removed-from-DOM) nodes are pruned before each new batch is added.
 */
const globalAudioRegistry = new Set();

/* ── Centralised Playback State ─────────────────────────────────────────────
 * A plain mutable object ("ref" pattern) — NOT a closed-over primitive — so
 * Media Session action handlers always read the CURRENT values at call time,
 * never a stale snapshot captured when the handler was first registered.
 *
 *  queue  — song data objects for the active playback queue
 *  nodes  — HTMLAudioElement|null — parallel array to queue[]
 *           (null means that song has no audio preview URL)
 *  index  — position of the currently-playing song in queue / nodes
 */
const pbState = {
  queue: [],
  nodes: [],
  index: -1,
};

/* ── Playback Debug Mode ──────────────────────────────────────────────────
 * Set PLAYBACK_DEBUG = true to enable verbose trace logs for every
 * playback event: play, ended, crossfade, Media Session, queue changes.
 * Set to false to suppress all verbose logs in production.
 * ──────────────────────────────────────────────────────────────────────── */
const PLAYBACK_DEBUG = true;

/* ── Queue-finished sentinel ──────────────────────────────────────────────
 * Set to true by stopPlaybackAtEnd() after the final song completes.
 * Prevents any automatic queue advance from starting a new song.
 * Reset to false by playSongByIndex() when the user manually starts playback
 * (clicking a song, starting shuffle, opening favourites, new search etc.).
 * ──────────────────────────────────────────────────────────────────────── */
let playbackQueueFinished = false;

/* ── Intentional-transition sentinel ─────────────────────────────────────
 * Set to true immediately before a programmatic next/prev/seek action that
 * will trigger a 'pause' event on the current audio node as a side-effect
 * (e.g. pausing the old track before starting the next one, or some browsers
 * firing pause+play around a currentTime seek).
 *
 * When true, the 'pause' event handler skips the
 *   navigator.mediaSession.playbackState = 'paused'
 * update so the OS notification never briefly flickers to a "paused" state
 * during what is purely an internal transition.
 *
 * Reset to false automatically after a short timeout (16 ms — one frame) so
 * genuine user pauses are still reflected correctly.
 * ──────────────────────────────────────────────────────────────────────── */
let _intentionalTransition = false;
let _intentionalTransitionTimer = null;

/** Mark the next pause event(s) as intentional (suppress notification flicker). */
function _beginIntentionalTransition() {
  _intentionalTransition = true;
  /* Safety: auto-reset after one animation frame in case 'play' never fires */
  if (_intentionalTransitionTimer !== null) clearTimeout(_intentionalTransitionTimer);
  _intentionalTransitionTimer = setTimeout(() => {
    _intentionalTransition = false;
    _intentionalTransitionTimer = null;
  }, 16);
}

/** Reset the sentinel immediately (called at the start of the new 'play' event). */
function _endIntentionalTransition() {
  _intentionalTransition = false;
  if (_intentionalTransitionTimer !== null) {
    clearTimeout(_intentionalTransitionTimer);
    _intentionalTransitionTimer = null;
  }
}


/* ── Initialise ─────────────────────────────────── */
window.addEventListener('DOMContentLoaded', () => {
  initMediaSession(); /* register Media Session handlers before first play */
  fetchCatalogue();

  searchBtn.addEventListener('click', runSearch);
  clearBtn.addEventListener('click', clearSearch);
  retryBtn.addEventListener('click', fetchCatalogue);

  /* Search on Enter key in any input */
  [searchTitleEl, searchArtistEl, searchAlbumEl].forEach(input => {
    input.addEventListener('keydown', e => { if (e.key === 'Enter') runSearch(); });
  });

  /* Keyboard shortcut: press '/' anywhere outside an input to focus Search */
  document.addEventListener('keydown', e => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
    e.preventDefault();
    searchTitleEl.focus();
    document.getElementById('search-section')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });

  /* Cover-art play/pause overlay + download + tag-chip delegation on resultsGrid */
  resultsGrid.addEventListener('click', e => {
    /* Cover art Play/Pause toggle */
    const playOverlay = e.target.closest('.card-art-play-btn');
    if (playOverlay) {
      const card = playOverlay.closest('.song-card');
      const audio = card?.querySelector('audio.card-audio');
      if (audio) {
        if (audio.paused) resumeOrPlayAudio(audio);
        else audio.pause();
      }
      return;
    }

    /* Download */
    const btn = e.target.closest('.btn-download');
    if (btn && btn.dataset.url) {
      downloadSong(btn.dataset.url, btn.dataset.filename || 'song.mp3', btn);
      return;
    }

    /* Clickable tag chip */
    const chip = e.target.closest('.tag-chip');
    if (chip) {
      filterByTag(chip.dataset.field, chip.dataset.value);
    }
  });

  /* Dismiss active tag from the tag bar */
  document.getElementById('activeTagBar').addEventListener('click', e => {
    const dismiss = e.target.closest('.active-tag-dismiss');
    if (dismiss) clearTagFilter(dismiss.dataset.field);
  });

  /* ── Recent section: toggle on header click / keyboard ── */
  recentToggleBtn.addEventListener('click', e => {
    /* Don't toggle when the user clicks inside the filter input or clear btn */
    if (e.target.closest('.recent-filter-wrap')) return;
    toggleRecentSection();
  });
  recentToggleBtn.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (!e.target.closest('.recent-filter-wrap')) toggleRecentSection();
    }
  });

  /* ── Recent section: live filter ── */
  recentFilterInput.addEventListener('input', () => {
    const q = normalize(recentFilterInput.value);
    recentFilterClear.classList.toggle('d-none', q === '');
    buildRecentGrid(filterRecentSongs(q));
  });

  recentFilterClear.addEventListener('click', e => {
    e.stopPropagation(); /* prevent header toggle */
    recentFilterInput.value = '';
    recentFilterClear.classList.add('d-none');
    buildRecentGrid(recentSongs);
    recentFilterInput.focus();
  });

  /* Cover-art play/pause overlay + download + tag-chip delegation for the recent grid */
  recentGrid.addEventListener('click', e => {
    const playOverlay = e.target.closest('.card-art-play-btn');
    if (playOverlay) {
      const card = playOverlay.closest('.song-card');
      const audio = card?.querySelector('audio.card-audio');
      if (audio) {
        if (audio.paused) resumeOrPlayAudio(audio);
        else audio.pause();
      }
      return;
    }

    const btn = e.target.closest('.btn-download');
    if (btn && btn.dataset.url) {
      downloadSong(btn.dataset.url, btn.dataset.filename || 'song.mp3', btn);
      return;
    }
    const chip = e.target.closest('.tag-chip');
    if (chip) {
      filterByTag(chip.dataset.field, chip.dataset.value);
    }
  });
});

/* ── Fetch from API (direct first, CORS-proxy fallback) ──── */
async function fetchCatalogue() {
  showState('loading');

  let data = null;
  let lastErr;

  /* 1️⃣  Try the API directly — works now that CORS is enabled on the backend */
  try {
    const res = await fetch(API_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
    console.info('Fetched catalogue directly from API.');
  } catch (err) {
    lastErr = err;
    console.warn('Direct fetch failed, trying CORS proxies…', err);
  }

  /* 2️⃣  Fallback: try each CORS proxy in turn */
  if (!data) {
    for (const buildProxy of CORS_PROXIES) {
      try {
        const proxyUrl = buildProxy(API_URL);
        const res = await fetch(proxyUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const json = await res.json();

        /* allorigins wraps the payload in { contents: "...", status: {} } */
        data = typeof json.contents === 'string' ? JSON.parse(json.contents) : json;
        console.info('Fetched catalogue via proxy:', proxyUrl);
        break;
      } catch (err) {
        lastErr = err;
        console.warn('Proxy attempt failed, trying next…', err);
      }
    }
  }

  if (!data) {
    console.error('Direct fetch and all proxies failed:', lastErr);
    const navCountEl = document.getElementById('navCatalogueCount');
    const navPillEl = document.getElementById('navCataloguePill');
    if (navCountEl) navCountEl.textContent = 'Offline';
    if (navPillEl) navPillEl.classList.remove('is-live');
    showState('error');
    return;
  }

  /* Keep only records that have a title (skip placeholder rows) */
  allSongs = (Array.isArray(data) ? data : []).filter(
    s => s.title && s.title.trim() !== ''
  );

  const navCountEl = document.getElementById('navCatalogueCount');
  const navPillEl = document.getElementById('navCataloguePill');
  if (navCountEl) navCountEl.textContent = `${allSongs.length.toLocaleString()} Tracks Live`;
  if (navPillEl) navPillEl.classList.add('is-live');

  showState('idle');
  setStatus(`Catalogue loaded — ${allSongs.length.toLocaleString()} songs available. Use the search above to find your music.`);

  /* Populate the Recently Released section */
  renderRecentSection();

  /* Handle PWA home-screen shortcut (/?action=shuffle) */
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('action') === 'shuffle') {
      document.getElementById('shuffleBtn')?.click();
      window.history.replaceState({}, '', window.location.pathname);
    }
  } catch { /* non-fatal */ }
}


/* ── Recently Released Section ─────────────────── */
/**
 * Grabs the last 20 songs from allSongs (newest last assumed),
 * stores them in recentSongs, then renders the grid.
 */
function renderRecentSection() {
  recentSongs = allSongs.slice(-20).reverse(); /* newest first */
  recentFilterInput.value = '';
  recentFilterClear.classList.add('d-none');
  buildRecentGrid(recentSongs);
  recentSection.classList.remove('d-none');
  expandRecentSection(false); /* show expanded, no animation on first load */
}

/* ── Collapse / Expand helpers ───────────────────── */

/**
 * Collapses the recent section body with a smooth slide-up animation.
 * Hides the filter input and shows the teaser summary pill.
 * @param {boolean} [animate=true]
 */
function collapseRecentSection(animate = true) {
  if (recentSection.classList.contains('recent-collapsed')) return; /* already collapsed */

  const body = recentBody;

  if (animate) {
    /* Lock current height so the transition has a start point */
    body.style.height = body.scrollHeight + 'px';
    /* Force reflow */
    body.offsetHeight; // eslint-disable-line no-unused-expressions
    body.style.height = '0';
  } else {
    body.style.height = '0';
  }

  recentSection.classList.add('recent-collapsed');
  recentToggleBtn.setAttribute('aria-expanded', 'false');
  recentChevronIcon.classList.replace('bi-chevron-up', 'bi-chevron-down');

  /* Show teaser, hide filter */
  recentFilterWrap.classList.add('d-none');
  recentTeaser.textContent = `${recentSongs.length} songs — click to expand`;
  recentTeaser.classList.remove('d-none');
}

/**
 * Expands the recent section body with a smooth slide-down animation.
 * Restores the filter input.
 * @param {boolean} [animate=true]
 */
function expandRecentSection(animate = true) {
  if (!recentSection.classList.contains('recent-collapsed') && animate) return; /* already open */

  const body = recentBody;

  recentSection.classList.remove('recent-collapsed');
  recentToggleBtn.setAttribute('aria-expanded', 'true');
  recentChevronIcon.classList.replace('bi-chevron-down', 'bi-chevron-up');

  /* Hide teaser, restore filter */
  recentTeaser.classList.add('d-none');
  recentFilterWrap.classList.remove('d-none');

  if (animate) {
    /* Measure natural height */
    body.style.height = body.scrollHeight + 'px';
    body.addEventListener('transitionend', function onEnd() {
      body.style.height = ''; /* let CSS auto-size after animation */
      body.removeEventListener('transitionend', onEnd);
    }, { once: true });
  } else {
    body.style.height = '';
  }
}

/** Toggles between collapsed and expanded. */
function toggleRecentSection() {
  if (recentSection.classList.contains('recent-collapsed')) {
    expandRecentSection();
  } else {
    collapseRecentSection();
  }
}

/**
 * Filters recentSongs by a query string across title, artist,
 * album, featuring, genre, and category fields.
 * @param {string} q  Already-normalized query
 * @returns {object[]} Matching song objects
 */
function filterRecentSongs(q) {
  if (!q) return recentSongs;
  return recentSongs.filter(song => {
    return (
      normalize(song.title).includes(q) ||
      normalize(song.artist).includes(q) ||
      normalize(song.album || '').includes(q) ||
      normalize(song.featuring || '').includes(q) ||
      normalize(song.genre || '').includes(q) ||
      normalize(song.category || '').includes(q)
    );
  });
}

/**
 * Renders a list of songs into the recentGrid and updates the count bar.
 * Reuses the same card-building logic as renderResults().
 * @param {object[]} songs
 */
function buildRecentGrid(songs) {
  recentGrid.innerHTML = '';
  recentEmptyState.classList.add('d-none');

  if (songs.length === 0) {
    recentEmptyState.classList.remove('d-none');
    recentCountBar.innerHTML = '';
    return;
  }

  /* Count bar */
  const q = normalize(recentFilterInput.value);
  recentCountBar.innerHTML = q
    ? `<i class="bi bi-funnel-fill me-1"></i> <strong>${songs.length}</strong> of ${recentSongs.length} recent songs match <em>"${escHtml(q)}"</em>`
    : `<i class="bi bi-clock-history me-1"></i> Showing the <strong>${songs.length}</strong> most recently added songs`;

  const audioNodes = [];

  songs.forEach((song, idx) => {
    const isImageUrl = src =>
      src && src.trim() !== '' &&
      !(src.includes('/video/upload/') && !src.match(/\.(jpg|jpeg|png|webp|gif)$/i));

    const artHTML = isImageUrl(song.songArt)
      ? `<img
           src="${escAttr(song.songArt)}"
           alt="${escAttr(song.title)} cover art"
           class="card-art"
           loading="lazy"
           onerror="this.outerHTML='<div class=card-art-fallback><img src=\\'${BRAND_LOGO_ICON}\\' alt=\\'SJr Music\\' class=\\'card-art-fallback-logo\\' /></div>'"
         />`
      : BRAND_ART_FALLBACK_HTML;

    const featuringChips = (song.featuring || '')
      .split(/,|&|\bfeat\.?\b|\bft\.?\b/i)
      .map(n => n.trim())
      .filter(Boolean)
      .map(name =>
        `<button class="tag-chip tag-chip--artist" data-field="artist" data-value="${escAttr(name)}" title="Filter by ${escAttr(name)}">${escHtml(name)}</button>`
      ).join('');

    const chip = (field, value, extraCls = '') => {
      if (!value || !value.trim()) return escHtml(value);
      return `<button class="tag-chip ${extraCls}" data-field="${field}" data-value="${escAttr(value)}" title="Filter by ${escAttr(value)}">${escHtml(value)}</button>`;
    };

    const playCountVal = (song.playCount != null && song.playCount !== '') ? Number(song.playCount) : 0;
    const playCountRow = `
      <li class="detail-row">
        <span class="detail-label">Plays</span>
        <span class="detail-value detail-play-count"><i class="bi bi-play-circle-fill me-1"></i>${playCountVal.toLocaleString()}</span>
      </li>`;

    const rows = [
      { label: 'Artist', valueHtml: `<span class="detail-value detail-artist">${escHtml(song.artist)}</span>`, raw: song.artist },
      { label: 'Featuring', valueHtml: featuringChips ? `<span class="detail-value tag-chips-wrap">${featuringChips}</span>` : '', raw: song.featuring || '' },
      { label: 'Category', valueHtml: `<span class="detail-value detail-category">${chip('category', song.category || '', 'tag-chip--category')}</span>`, raw: song.category || '' },
      { label: 'Genre', valueHtml: `<span class="detail-value">${chip('genre', song.genre || '', 'tag-chip--genre')}</span>`, raw: song.genre || '' },
      { label: 'Album', valueHtml: `<span class="detail-value">${chip('album', song.album || '', 'tag-chip--album')}</span>`, raw: song.album || '' },
      { label: 'Released', valueHtml: `<span class="detail-value">${chip('released', song.released || '', 'tag-chip--released')}</span>`, raw: song.released || '' },
    ]
      .filter(r => r.raw.trim() !== '')
      .map(r => `
      <li class="detail-row">
        <span class="detail-label">${r.label}</span>
        ${r.valueHtml}
      </li>`)
      .join('') + playCountRow;

    const hasAudio = isValidAudioUrl(song.songUrl);
    const audioHTML = hasAudio
      ? `<audio class="card-audio" controls preload="none" data-card-index="recent-${idx}">
           <source src="${escAttr(song.songUrl)}" type="audio/mpeg" />
         </audio>`
      : `<p class="no-preview"><i class="bi bi-slash-circle me-1"></i>Preview unavailable</p>`;

    const dlFilename = song.title + ' - ' + song.artist + (song.featuring && song.featuring.trim() ? ' ft. ' + song.featuring : '') + '.mp3';
    const downloadHTML = hasAudio
      ? `<button
           class="btn-download"
           data-url="${escAttr(song.songUrl)}"
           data-filename="${escAttr(dlFilename)}">
           <i class="bi bi-download me-2"></i>Download ${escHtml(song.artist)} – ${escHtml(song.title)}
         </button>`
      : '';

    /* NEW badge on every recent card */
    const newBadge = `<span class="recent-new-badge"><i class="bi bi-lightning-charge-fill me-1"></i>NEW</span>`;

    const playOverlayHTML = hasAudio
      ? `<button type="button" class="card-art-play-btn" aria-label="Play ${escAttr(song.title)}" title="Play / Pause"><i class="bi bi-play-fill"></i></button>`
      : '';

    const cardEl = document.createElement('div');
    cardEl.className = 'song-card';
    cardEl.style.animationDelay = `${Math.min(idx * 0.04, 0.5)}s`;
    cardEl.dataset.cardIndex = `recent-${idx}`;
    cardEl.innerHTML = `
      <div class="card-num" data-num="${idx + 1}">${idx + 1}</div>
      ${newBadge}
      <div class="card-art-wrap">
        ${artHTML}
        ${playOverlayHTML}
      </div>
      <div class="card-body">
        <h2 class="card-heading">
          <i class="bi bi-music-note-beamed me-1 card-heading-icon"></i>${escHtml(song.artist)} – ${escHtml(song.title)}
        </h2>
        <ul class="detail-list">
          ${rows}
        </ul>
        <div class="card-player">
          ${audioHTML}
        </div>
        ${downloadHTML}
      </div>`;

    recentGrid.appendChild(cardEl);

    const audioEl = cardEl.querySelector('audio.card-audio');
    audioNodes.push(audioEl);
  });

  wireAudioAutoplay(audioNodes, songs);
}

/* ── Search / Filter ───────────────────────────── */

function runSearch() {
  const qTitle = normalize(searchTitleEl.value);
  const qArtist = normalize(searchArtistEl.value);
  const qAlbum = normalize(searchAlbumEl.value);
  const { category: qCategory, genre: qGenre, released: qReleased } = tagFilter;

  const hasInput = qTitle || qArtist || qAlbum || qCategory || qGenre || qReleased;
  if (!hasInput) {
    setStatus('Please enter at least one search term to get results.');
    showState('idle');
    return;
  }

  const filtered = allSongs.filter(song => {
    const titleMatch = !qTitle || normalize(song.title).includes(qTitle);
    const artistMatch = !qArtist || normalize(song.artist).includes(qArtist)
      || normalize(song.featuring || '').includes(qArtist);
    const albumMatch = !qAlbum || normalize(song.album || '').includes(qAlbum);
    const categoryMatch = !qCategory || normalize(song.category || '') === qCategory;
    const genreMatch = !qGenre || normalize(song.genre || '') === qGenre;
    const releasedMatch = !qReleased || normalize(song.released || '') === qReleased;
    return titleMatch && artistMatch && albumMatch && categoryMatch && genreMatch && releasedMatch;
  });

  /* Sort alphabetically by title */
  filtered.sort((a, b) => a.title.localeCompare(b.title));

  renderResults(filtered, { qTitle, qArtist, qAlbum, qCategory, qGenre, qReleased });

  /* Clear inputs after search so the fields are ready for a new query */
  searchTitleEl.value = '';
  searchArtistEl.value = '';
  searchAlbumEl.value = '';

  /* Collapse the recently released section to give results more focus */
  collapseRecentSection();
}

/* ── Tag-chip filter ────────────────────────────── */
/**
 * Called when a clickable chip inside a song card is clicked.
 * @param {'artist'|'category'|'genre'|'album'|'released'} field
 * @param {string} value  Raw (unescaped) value from data-value
 */
function filterByTag(field, value) {
  /* Scroll the search bar into view for feedback */
  document.getElementById('search-section').scrollIntoView({ behavior: 'smooth', block: 'center' });

  if (field === 'artist') {
    /* Featuring artist → populate the Artist search input */
    searchArtistEl.value = value;
  } else if (field === 'album') {
    /* Album → populate the Album search input */
    searchAlbumEl.value = value;
  } else if (field === 'category' || field === 'genre' || field === 'released') {
    /* Tag-only fields → store in tagFilter state */
    tagFilter[field] = normalize(value);
    renderTagBar();
  }

  runSearch();
}

/* Clear a single tag filter field */
function clearTagFilter(field) {
  if (field in tagFilter) {
    tagFilter[field] = '';
    renderTagBar();
    /* Re-run search (or reset if nothing is left to filter on) */
    const qTitle = normalize(searchTitleEl.value);
    const qArtist = normalize(searchArtistEl.value);
    const qAlbum = normalize(searchAlbumEl.value);
    const anyLeft = qTitle || qArtist || qAlbum ||
      tagFilter.category || tagFilter.genre || tagFilter.released;
    if (anyLeft) {
      runSearch();
    } else {
      showState('idle');
      setStatus(`Catalogue loaded — ${allSongs.length} songs available. Use the search above to find your music.`);
    }
  }
}

/* Render active tag pills above the results grid */
function renderTagBar() {
  const bar = document.getElementById('activeTagBar');
  const labels = { category: 'Category', genre: 'Genre', released: 'Released' };

  const chips = Object.entries(tagFilter)
    .filter(([, v]) => v !== '')
    .map(([field, val]) => `
      <span class="active-tag">
        <i class="bi bi-funnel-fill me-1" style="font-size:.7rem"></i>
        ${labels[field]}: <strong>${escHtml(val)}</strong>
        <button class="active-tag-dismiss" data-field="${field}" title="Remove filter" aria-label="Remove ${labels[field]} filter">
          <i class="bi bi-x"></i>
        </button>
      </span>`)
    .join('');

  bar.innerHTML = chips;
  bar.classList.toggle('d-none', chips === '');
}

/* ── Clear ─────────────────────────────────────── */
function clearSearch() {
  searchTitleEl.value = '';
  searchArtistEl.value = '';
  searchAlbumEl.value = '';
  tagFilter = { category: '', genre: '', released: '' };
  renderTagBar();
  showState('idle');
  setStatus(`Catalogue loaded — ${allSongs.length} songs available. Use the search above to find your music.`);

  /* Re-expand the recently released section */
  expandRecentSection();
}

/* ── Render (card grid) ──────────────────────────── */
function renderResults(songs, query = {}) {
  if (songs.length === 0) {
    showState('empty');
    return;
  }

  /* Reset grid */
  resultsGrid.innerHTML = '';

  /* Collect audio elements as we build cards so we can wire autoplay */
  const audioNodes = [];

  songs.forEach((song, idx) => {

    /* ── Song art ── */
    const isImageUrl = src =>
      src && src.trim() !== '' &&
      !(src.includes('/video/upload/') && !src.match(/\.(jpg|jpeg|png|webp|gif)$/i));

    const artHTML = isImageUrl(song.songArt)
      ? `<img
           src="${escAttr(song.songArt)}"
           alt="${escAttr(song.title)} cover art"
           class="card-art"
           loading="lazy"
           onerror="this.outerHTML='<div class=card-art-fallback><img src=\\'${BRAND_LOGO_ICON}\\' alt=\\'SJr Music\\' class=\\'card-art-fallback-logo\\' /></div>'"
         />`
      : BRAND_ART_FALLBACK_HTML;

    /* ── Detail rows — only render a row if value exists ── */

    /* Featuring: split on common delimiters and render individual clickable chips */
    const featuringChips = (song.featuring || '')
      .split(/,|&|\bfeat\.?\b|\bft\.?\b/i)
      .map(n => n.trim())
      .filter(Boolean)
      .map(name =>
        `<button class="tag-chip tag-chip--artist" data-field="artist" data-value="${escAttr(name)}" title="Filter by ${escAttr(name)}">${escHtml(name)}</button>`
      ).join('');

    /* Simple single-value chip builder for category / genre / album / released */
    const chip = (field, value, extraCls = '') => {
      if (!value || !value.trim()) return escHtml(value);
      return `<button class="tag-chip ${extraCls}" data-field="${field}" data-value="${escAttr(value)}" title="Filter by ${escAttr(value)}">${escHtml(value)}</button>`;
    };

    const playCountVal = (song.playCount != null && song.playCount !== '') ? Number(song.playCount) : 0;
    const playCountRow = `
      <li class="detail-row">
        <span class="detail-label">Plays</span>
        <span class="detail-value detail-play-count"><i class="bi bi-play-circle-fill me-1"></i>${playCountVal.toLocaleString()}</span>
      </li>`;

    const rows = [
      { label: 'Artist', valueHtml: `<span class="detail-value detail-artist">${escHtml(song.artist)}</span>`, raw: song.artist },
      { label: 'Featuring', valueHtml: featuringChips ? `<span class="detail-value tag-chips-wrap">${featuringChips}</span>` : '', raw: song.featuring || '' },
      { label: 'Category', valueHtml: `<span class="detail-value detail-category">${chip('category', song.category || '', 'tag-chip--category')}</span>`, raw: song.category || '' },
      { label: 'Genre', valueHtml: `<span class="detail-value">${chip('genre', song.genre || '', 'tag-chip--genre')}</span>`, raw: song.genre || '' },
      { label: 'Album', valueHtml: `<span class="detail-value">${chip('album', song.album || '', 'tag-chip--album')}</span>`, raw: song.album || '' },
      { label: 'Released', valueHtml: `<span class="detail-value">${chip('released', song.released || '', 'tag-chip--released')}</span>`, raw: song.released || '' },
    ]
      .filter(r => r.raw.trim() !== '')
      .map(r => `
      <li class="detail-row">
        <span class="detail-label">${r.label}</span>
        ${r.valueHtml}
      </li>`)
      .join('') + playCountRow;

    /* ── Audio preview ── */
    const hasAudio = isValidAudioUrl(song.songUrl);
    const audioHTML = hasAudio
      ? `<audio class="card-audio" controls preload="none" data-card-index="${idx}">
           <source src="${escAttr(song.songUrl)}" type="audio/mpeg" />
         </audio>`
      : `<p class="no-preview"><i class="bi bi-slash-circle me-1"></i>Preview unavailable</p>`;

    /* ── Download button ── */
    const dlFilename = song.title + ' - ' + song.artist + (song.featuring && song.featuring.trim() ? ' ft. ' + song.featuring : '') + '.mp3';
    const downloadHTML = hasAudio
      ? `<button
           class="btn-download"
           data-url="${escAttr(song.songUrl)}"
           data-filename="${escAttr(dlFilename)}">
           <i class="bi bi-download me-2"></i>Download ${escHtml(song.artist)} – ${escHtml(song.title)}
         </button>`
      : '';

    /* ── Build card as a real DOM element so we can grab the audio node ── */
    const playOverlayHTML = hasAudio
      ? `<button type="button" class="card-art-play-btn" aria-label="Play ${escAttr(song.title)}" title="Play / Pause"><i class="bi bi-play-fill"></i></button>`
      : '';

    const cardEl = document.createElement('div');
    cardEl.className = 'song-card';
    cardEl.style.animationDelay = `${Math.min(idx * 0.05, 0.5)}s`;
    cardEl.dataset.cardIndex = idx;
    cardEl.innerHTML = `
      <div class="card-num" data-num="${idx + 1}">${idx + 1}</div>
      <div class="card-art-wrap">
        ${artHTML}
        ${playOverlayHTML}
      </div>
      <div class="card-body">
        <h2 class="card-heading">
          <i class="bi bi-music-note-beamed me-1 card-heading-icon"></i>${escHtml(song.artist)} – ${escHtml(song.title)}
        </h2>
        <ul class="detail-list">
          ${rows}
        </ul>
        <div class="card-player">
          ${audioHTML}
        </div>
        ${downloadHTML}
      </div>`;

    resultsGrid.appendChild(cardEl);

    /* Grab the live <audio> node (null if song has no preview) */
    const audioEl = cardEl.querySelector('audio.card-audio');
    audioNodes.push(audioEl); /* keeps index alignment with songs[] */
  });

  /* ── Wire autoplay + single-playback enforcement ── */
  wireAudioAutoplay(audioNodes, songs);

  showState('results');

  const labelParts = [];
  if (query.qTitle) labelParts.push(`title "${query.qTitle}"`);
  if (query.qArtist) labelParts.push(`artist "${query.qArtist}"`);
  if (query.qAlbum) labelParts.push(`album "${query.qAlbum}"`);
  if (query.qCategory) labelParts.push(`category "${query.qCategory}"`);
  if (query.qGenre) labelParts.push(`genre "${query.qGenre}"`);
  if (query.qReleased) labelParts.push(`released "${query.qReleased}"`);

  setStatus(
    `Showing results for ${labelParts.join(', ')} — sorted A–Z`,
    songs.length
  );
}

/* ── Autoplay wiring ──────────────────────────────── */

/**
 * How many seconds before the end of the current track the crossfade window opens.
 * Matches Spotify's default crossfade behaviour.
 */
const CROSSFADE_DURATION = 5; /* seconds */

/**
 * Module-level sentinel that tracks an in-progress crossfade so the global
 * single-playback enforcer knows NOT to pause the fading-out track when the
 * incoming track fires its 'play' event.
 *
 *  { from: HTMLAudioElement, to: HTMLAudioElement }  — crossfade in progress
 *  null                                              — no crossfade active
 */
let activeCrossfadePair = null;

/**
 * Sentinel: set to true by stopPlaybackAtEnd() while the 'pause' event
 * handler's 50 ms timer is running.  Prevents the timer from clearing the
 * now-playing highlight on the final song after the queue ends.
 * Reset to false immediately after the timer fires.
 */
let _stoppingAtQueueEnd = false;

/* ── Audio Buffer Memory Management & Mid-Track Stream Recovery ────────────
 * Fixes two Android Chrome mobile streaming bugs:
 *  1. Accumulating 30–50 loaded <audio> elements during long Shuffle queues
 *     causes Android Chrome to evict active media pipelines under memory
 *     pressure, stopping playback abruptly mid-track.
 *  2. When a mobile 4G stream drops/stalls or Android evicts the decoder,
 *     tapping Play implicitly reloads the <audio> element from 0:00 instead
 *     of continuing from where it stopped.
 * ──────────────────────────────────────────────────────────────────────── */

const MAX_STREAM_RETRIES = 3;
const STALL_WATCHDOG_MS = 8500;

/** Lazily returns per-<audio> recovery & resume tracking state. */
function getAudioResumeState(audio) {
  if (!audio._sjrResume) {
    audio._sjrResume = {
      lastGoodTime: 0,
      interruptedAt: null,
      wasPlaying: false,
      retryCount: 0,
      stallTimer: null,
      retryTimer: null,
      recovering: false,
      resettingBuffer: false,
      progressAnchorTime: 0,
    };
  }
  return audio._sjrResume;
}

/** Clears timers and resets saved resume position (for intentional restarts / track switches). */
function resetAudioResumeState(audio) {
  if (!audio) return;
  const st = getAudioResumeState(audio);
  if (st.stallTimer) { clearTimeout(st.stallTimer); st.stallTimer = null; }
  if (st.retryTimer) { clearTimeout(st.retryTimer); st.retryTimer = null; }
  st.lastGoodTime = 0;
  st.interruptedAt = null;
  st.wasPlaying = false;
  st.retryCount = 0;
  st.recovering = false;
  st.progressAnchorTime = 0;
}

/** Clears only pending stall/retry timers on an audio node. */
function clearAudioWatchdogs(audio) {
  if (!audio || !audio._sjrResume) return;
  const st = audio._sjrResume;
  if (st.stallTimer) { clearTimeout(st.stallTimer); st.stallTimer = null; }
  if (st.retryTimer) { clearTimeout(st.retryTimer); st.retryTimer = null; }
}

/**
 * Releases a finished/inactive <audio> element's decoded media buffer from RAM
 * while preserving its <source> URL so it can still be replayed later on demand.
 * Also restores volume = 1 (clears muted icon left by crossfade fade-out).
 */
function releaseAudioBuffer(audio) {
  if (!audio || !audio.paused) return;
  if (activeCrossfadePair && (activeCrossfadePair.from === audio || activeCrossfadePair.to === audio)) return;
  if (pbState.nodes[pbState.index] === audio) return;

  const st = getAudioResumeState(audio);
  resetAudioResumeState(audio);
  audio.volume = 1;
  audio.preload = 'none';

  /* Only flush if the element actually holds loaded media resources */
  if (audio.readyState === HTMLMediaElement.HAVE_NOTHING && audio.networkState === HTMLMediaElement.NETWORK_EMPTY) {
    return;
  }

  const sourceEl = audio.querySelector('source');
  const originalSrc = audio.dataset.audioSrc || sourceEl?.getAttribute('src') || audio.currentSrc || '';
  if (!originalSrc) return;
  audio.dataset.audioSrc = originalSrc;

  st.resettingBuffer = true;
  try {
    if (sourceEl) sourceEl.removeAttribute('src');
    audio.removeAttribute('src');
    audio.load(); /* instructs Chromium to release the WebMediaPlayer / demuxer buffer */
    if (sourceEl) sourceEl.setAttribute('src', originalSrc);
  } catch { /* non-fatal */ } finally {
    setTimeout(() => { st.resettingBuffer = false; }, 120);
  }
}

/**
 * Keeps at most the active track, the next preloaded track, and any in-flight
 * crossfade pair loaded in RAM — frees all other idle <audio> decoders.
 */
function pruneInactiveAudioBuffers(activeAudio, nextAudio) {
  for (const node of globalAudioRegistry) {
    if (!node || !node.paused) continue;
    if (node === activeAudio || node === nextAudio) continue;
    if (activeCrossfadePair && (activeCrossfadePair.from === node || activeCrossfadePair.to === node)) continue;
    if (node.readyState > HTMLMediaElement.HAVE_NOTHING || node.preload === 'auto') {
      releaseAudioBuffer(node);
    }
  }
}

/**
 * Safely seeks an audio element to `targetTime` once metadata is ready.
 */
function applyResumeSeek(audio, targetTime, shouldAutoPlay) {
  if (!audio || !isFinite(targetTime) || targetTime <= 0.5) return;

  const st = getAudioResumeState(audio);
  let sought = false;
  const doSeek = () => {
    if (sought) return;
    sought = true;
    audio.removeEventListener('loadedmetadata', doSeek);
    audio.removeEventListener('canplay', doSeek);
    const dur = isFinite(audio.duration) && audio.duration > 1 ? audio.duration : Infinity;
    const clamped = Math.min(targetTime, Math.max(0, dur - 0.75));
    if (clamped > 0.5) {
      _beginIntentionalTransition();
      try { audio.currentTime = clamped; } catch { /* ignore */ }
    }
    st.interruptedAt = null;
    st.recovering = false;
    if (shouldAutoPlay && audio.paused) {
      audio.play().catch(err => console.warn('[Recovery] resume play blocked:', err));
    }
  };

  if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) {
    doSeek();
  } else {
    audio.addEventListener('loadedmetadata', doSeek, { once: true });
    audio.addEventListener('canplay', doSeek, { once: true });
  }
}

/**
 * Reloads an errored/stalled/evicted <audio> node and restores playback
 * cleanly at `targetTime` instead of resetting to 0:00.
 */
function recoverAudioAt(audio, targetTime, shouldAutoPlay = true) {
  if (!audio) return;
  const st = getAudioResumeState(audio);
  clearAudioWatchdogs(audio);

  const sourceEl = audio.querySelector('source');
  const savedSrc = audio.dataset.audioSrc || sourceEl?.getAttribute('src') || '';
  if (sourceEl && savedSrc && !sourceEl.getAttribute('src')) {
    sourceEl.setAttribute('src', savedSrc);
  }

  st.recovering = true;
  st.interruptedAt = targetTime;
  _beginIntentionalTransition();

  console.info(
    `[Recovery] Reloading interrupted track at ${targetTime.toFixed(1)}s`,
    `(attempt ${st.retryCount}/${MAX_STREAM_RETRIES})`
  );

  const onReady = () => {
    audio.removeEventListener('loadedmetadata', onReady);
    audio.removeEventListener('canplay', onReady);
    applyResumeSeek(audio, targetTime, shouldAutoPlay);
  };

  audio.addEventListener('loadedmetadata', onReady, { once: true });
  audio.addEventListener('canplay', onReady, { once: true });
  audio.preload = 'auto';
  audio.volume = 1;
  audio.load();
}

/**
 * Unified Play / Resume helper for card Play overlays, Floating Dock, and
 * Media Session controls.  If the track was interrupted/errored/evicted
 * mid-song, reloads and resumes from its saved position instead of 0:00.
 */
function resumeOrPlayAudio(audio) {
  if (!audio) return Promise.resolve();
  const st = getAudioResumeState(audio);
  const restorePos = st.interruptedAt != null ? st.interruptedAt : st.lastGoodTime;

  /* If the element is in an error/evicted state and has a valid mid-song position, recover cleanly */
  if (restorePos > 3 && (audio.error || audio.readyState === HTMLMediaElement.HAVE_NOTHING || st.interruptedAt != null)) {
    st.retryCount = 0;
    st.wasPlaying = true;
    recoverAudioAt(audio, restorePos, true);
    return Promise.resolve();
  }

  return audio.play().catch(err => {
    console.warn('[Playback] play() failed:', err);
    if (restorePos > 3) {
      st.retryCount = 0;
      recoverAudioAt(audio, restorePos, true);
    }
  });
}

/* Auto-recover an active interrupted stream when mobile connectivity returns */
window.addEventListener('online', () => {
  const active = pbState.nodes[pbState.index];
  if (!active) return;
  const st = getAudioResumeState(active);
  if (st.wasPlaying && st.interruptedAt != null && active.paused && !active.ended) {
    st.retryCount = 0;
    console.info(`[Recovery] Network restored — resuming track at ${st.interruptedAt.toFixed(1)}s.`);
    recoverAudioAt(active, st.interruptedAt, true);
  }
});

/**
 * Registers a batch of <audio> nodes from one section into the global
 * registry and wires three behaviours:
 *
 *  1. Global single-playback  — 'play' pauses every other track, EXCEPT the
 *     fading-out half of an active crossfade (activeCrossfadePair.from).
 *
 *  2. Deferred next-track preload — after the current track fires 'canplaythrough'
 *     (the browser confirms it has enough data to play through without stalling)
 *     the next track's <audio> is switched to preload="auto" and buffered silently.
 *     This prevents starving the current track's own buffer.
 *
 *  3. Spotify-style crossfade — a 'timeupdate' watcher triggers once with
 *     ≤ CROSSFADE_DURATION seconds remaining.  The current track KEEPS PLAYING
 *     and fades to silence while the next track (already buffered) starts at
 *     volume 0 and fades up to full — both ramps running in parallel via
 *     requestAnimationFrame with an ease-in-out curve.
 *
 * ACTIVE-QUEUE GUARD:
 *   Every event handler that can ADVANCE playback (crossfade, ended fallback)
 *   checks that `audioNodes === pbState.nodes` before acting.  This is the
 *   single definitive fix for the queue-restart bug:
 *
 *   When the user loads Search results, pbState.nodes is set to the search
 *   audioNodes batch.  The Recently Released section's audioNodes are still in
 *   globalAudioRegistry and still have their event listeners attached.  Without
 *   this guard, a timeupdate on a recently-released audio node could trigger a
 *   crossfade into the NEXT recently-released song — calling nextAudio.play(),
 *   which fires the 'play' handler, which overwrites pbState.nodes with the
 *   recently-released batch.  Now playNextSong() navigates within recently-
 *   released instead of the search queue, and the queue appears to "restart".
 *
 *   The guard `audioNodes !== pbState.nodes` detects this scenario and aborts
 *   any automatic advance from a stale / background section.
 *
 * @param {(HTMLAudioElement|null)[]} audioNodes  Ordered array for one section
 *        (null entries for songs without a preview URL)
 * @param {object[]}                  songs       Song data objects (parallel)
 */
function wireAudioAutoplay(audioNodes, songs = []) {

  if (PLAYBACK_DEBUG) {
    console.debug('[Queue] wireAudioAutoplay called', {
      batchSize: audioNodes.length,
      validNodes: audioNodes.filter(Boolean).length,
      firstSong: songs[0]?.title,
      lastSong: songs[songs.length - 1]?.title,
    });
  }

  /* Prune any nodes that are no longer attached to the document */
  for (const node of globalAudioRegistry) {
    if (!document.contains(node)) globalAudioRegistry.delete(node);
  }

  /* Register each new node */
  audioNodes.forEach(a => { if (a) globalAudioRegistry.add(a); });

  /* ── Shared helpers ──────────────────────────────── */

  function ownerGrid(cardIndex) {
    return String(cardIndex).startsWith('recent-') ? recentGrid : resultsGrid;
  }

  function setNowPlaying(cardIndex) {
    [resultsGrid, recentGrid].forEach(grid => {
      grid.querySelectorAll('.song-card').forEach(card => {
        card.classList.remove('now-playing');
        const badge = card.querySelector('.card-num');
        if (badge) badge.innerHTML = badge.dataset.num;
        const playBtnIcon = card.querySelector('.card-art-play-btn i');
        if (playBtnIcon) playBtnIcon.className = 'bi bi-play-fill';
      });
    });

    if (cardIndex === null) return;

    const grid = ownerGrid(cardIndex);
    const card = grid.querySelector(`.song-card[data-card-index="${cardIndex}"]`);
    if (!card) return;
    card.classList.add('now-playing');
    const playBtnIcon = card.querySelector('.card-art-play-btn i');
    if (playBtnIcon) playBtnIcon.className = 'bi bi-pause-fill';
    const badge = card.querySelector('.card-num');
    if (badge) badge.innerHTML = `
      <span class="now-playing-badge">
        <span class="eq-bar"></span>
        <span class="eq-bar"></span>
        <span class="eq-bar"></span>
      </span>`;
  }

  /**
   * Animate volume from `from` → `to` over `durationMs` milliseconds using an
   * ease-in-out curve identical to Spotify's crossfade envelope.
   * The audio element continues playing — only its volume changes.
   */
  function rampVolume(audioEl, from, to, durationMs) {
    if (!audioEl) return;
    if (durationMs <= 0) { audioEl.volume = Math.max(0, Math.min(1, to)); return; }

    const startTime = performance.now();
    audioEl.volume = Math.max(0, Math.min(1, from));

    function step(now) {
      const progress = Math.min((now - startTime) / durationMs, 1);
      /* Cubic ease-in-out — gentle start, gentle finish */
      const eased = progress < 0.5
        ? 4 * progress * progress * progress
        : 1 - Math.pow(-2 * progress + 2, 3) / 2;
      audioEl.volume = Math.max(0, Math.min(1, from + (to - from) * eased));
      if (progress < 1) requestAnimationFrame(step);
      else audioEl.volume = Math.max(0, Math.min(1, to));
    }
    requestAnimationFrame(step);
  }

  function scrollToCard(audio) {
    if (!audio) return;
    const ci = audio.dataset.cardIndex;
    const card = ownerGrid(ci).querySelector(`.song-card[data-card-index="${ci}"]`);
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  /* ── Per-node wiring ─────────────────────────────── */

  audioNodes.forEach((audio, idx) => {
    if (!audio) return;

    const cardIndex = audio.dataset.cardIndex;
    let crossfadeTriggered = false;  /* guards against double-firing */
    let preloadScheduled = false;    /* guards against scheduling preload twice */

    /* ────────────────────────────────────────────────
       'play' event
       • Enforces global single-playback (pauses all others).
         Exception: if a crossfade is active and the other track is the
         fading-out half (activeCrossfadePair.from), it must NOT be paused —
         it still needs to play out its final seconds while fading to silence.
       • Updates pbState ONLY for the active queue batch.
       • Resets per-play state.
       • Schedules deferred preload of the next track.

       ACTIVE-QUEUE GUARD on pbState update:
         We only overwrite pbState.queue / pbState.nodes / pbState.index
         when this audio node is being played as part of the currently active
         queue (pbState.nodes === audioNodes), OR when pbState.nodes is empty
         (first play ever), OR when the user explicitly started this audio
         while playback was idle.

         This prevents a background section's 'play' event (e.g., Recently
         Released crossfade continuing) from silently hijacking pbState and
         redirecting playNextSong() into the wrong queue.
    ──────────────────────────────────────────────── */
    audio.addEventListener('play', () => {
      /* ── Bug 2 fix: end any in-flight intentional transition ────────────
         The new track is now playing — clear the transition sentinel so
         subsequent genuine pause events are handled normally.
      ──────────────────────────────────────────────────────────────────── */
      _endIntentionalTransition();

      if (PLAYBACK_DEBUG) {
        console.debug('[Playback] play event fired', {
          action: 'play',
          title: songs[idx]?.title,
          songId: songs[idx]?.id ?? songs[idx]?._id,
          batchIndex: idx,
          queueLength: audioNodes.length,
          pbStateIndex: pbState.index,
          pbStateQueueLength: pbState.nodes.length,
          isActiveBatch: audioNodes === pbState.nodes,
          currentTime: audio.currentTime,
          duration: audio.duration,
          paused: audio.paused,
          ended: audio.ended,
          src: audio.querySelector?.('source')?.src,
        });
      }

      for (const other of globalAudioRegistry) {
        if (other === audio) continue;
        if (other.paused) continue;

        /* Keep fading-out track alive during a crossfade */
        if (activeCrossfadePair &&
          activeCrossfadePair.from === other &&
          activeCrossfadePair.to === audio) continue;

        other.pause();
      }

      setNowPlaying(cardIndex);

      /* ── Sync central playback state ─────────────────────────────────
         Update pbState when:
           1. This batch IS the already-active queue (normal auto-advance).
           2. pbState is unset / empty (first-ever play on page load).
           3. This is a USER-INITIATED play — i.e. NOT triggered by an
              automatic crossfade.  When the user manually taps a song card
              from ANY section (search results, recently released, shuffle),
              they are explicitly switching the active queue to that section.
              Crossfade-triggered plays always set activeCrossfadePair first,
              so we detect user intent by checking that no crossfade is active
              for this specific (other→audio) pair.

         The only case we must NOT update pbState is when a background section's
         crossfade auto-advance fires — that would silently redirect next/prev
         navigation into the wrong queue.
      ── */
      const isCrossfadePlay = activeCrossfadePair && activeCrossfadePair.to === audio;
      const isUserInitiated = !isCrossfadePlay;

      if (audioNodes === pbState.nodes || pbState.nodes.length === 0 || isUserInitiated) {
        pbState.queue = songs;
        pbState.nodes = audioNodes;
        pbState.index = idx;
        /* Also reset the queue-finished flag when user picks a new song */
        if (isUserInitiated) playbackQueueFinished = false;

        if (PLAYBACK_DEBUG) {
          console.debug('[Queue] pbState updated', {
            reason: isUserInitiated ? 'user-initiated' : 'active-batch',
            title: songs[idx]?.title,
            index: idx,
            queueLength: audioNodes.length,
          });
        }
      } else {
        /* Background crossfade auto-advance — do NOT hijack pbState */
        if (PLAYBACK_DEBUG) {
          console.warn('[Queue] IGNORED pbState update — background crossfade auto-advance', {
            firingTitle: songs[idx]?.title,
            activeBatchFirstSong: pbState.queue[0]?.title,
            activeBatchLength: pbState.nodes.length,
          });
        }
      }

      updateMediaSessionMeta(songs[idx]);
      document.dispatchEvent(new CustomEvent('sjr:playbackstart', {
        detail: { song: songs[idx], audio },
      }));
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'playing';
      }

      /* ── Keep Android's MediaSession alive: stop heartbeat while playing
         (not needed) and push initial position state immediately so the
         lock-screen seek bar renders correctly from the first frame. ── */
      _stopMediaSessionHeartbeat();
      _syncPositionState(audio);

      /* Fresh-play resets */
      crossfadeTriggered = false;
      preloadScheduled = false;
      audio.volume = 1;

      /* ── Mid-song resume protection & buffer pruning ─────────────────── */
      const st = getAudioResumeState(audio);
      clearAudioWatchdogs(audio);
      st.wasPlaying = true;

      /* If Android Chrome silently reloaded/evicted an interrupted track and
         reset currentTime to 0 when the user tapped Play, jump straight back
         to the saved mid-song position instead of restarting from 0:00. */
      const savedResumePos = st.interruptedAt != null ? st.interruptedAt : st.lastGoodTime;
      if (!st.recovering && savedResumePos > 3 && audio.currentTime < 1.5) {
        console.info(`[Recovery] Restoring interrupted position ${savedResumePos.toFixed(1)}s on play.`);
        applyResumeSeek(audio, savedResumePos, false);
      } else {
        st.interruptedAt = null;
      }

      /* Release buffered decoders from old finished tracks to avoid Android RAM eviction */
      let nextPlayable = null;
      for (let n = idx + 1; n < audioNodes.length; n++) {
        if (audioNodes[n]) { nextPlayable = audioNodes[n]; break; }
      }
      pruneInactiveAudioBuffers(audio, nextPlayable);

      /* ── Deferred preload: wait until this track has enough data ──
         'canplaythrough' fires when the browser estimates it can play
         to the end of the file without stopping to buffer.  Only then
         do we start buffering the next track, so we don't fight for
         bandwidth with the currently streaming audio.                 */
      scheduleNextPreload(audio, idx, audioNodes, () => {
        preloadScheduled = true;
      });
    });

    /* ── Track manual seeks so scrubbing to 0:00 is always respected ── */
    audio.addEventListener('seeked', () => {
      const st = getAudioResumeState(audio);
      if (st.recovering || st.resettingBuffer) return;
      st.lastGoodTime = audio.currentTime;
      st.progressAnchorTime = audio.currentTime;
      st.interruptedAt = null;
    });

    /* ── Stall / Waiting watchdog — recover silent 4G freezes mid-track ── */
    function armStallWatchdog(reason) {
      const st = getAudioResumeState(audio);
      if (st.resettingBuffer || st.recovering || audio.paused || audio.ended) return;
      if (audio !== pbState.nodes[pbState.index]) return;
      if (st.stallTimer) return; /* already armed */

      const stalledAt = Math.max(audio.currentTime || 0, st.lastGoodTime || 0);
      st.stallTimer = setTimeout(() => {
        st.stallTimer = null;
        if (audio.paused || audio.ended || audio !== pbState.nodes[pbState.index]) return;
        /* Only recover if playback truly did not advance */
        if (Math.abs(audio.currentTime - stalledAt) > 0.4) return;
        if (!navigator.onLine) {
          st.interruptedAt = Math.max(stalledAt, st.lastGoodTime);
          return;
        }
        if (st.retryCount < MAX_STREAM_RETRIES) {
          st.retryCount++;
          console.warn(`[Recovery] Audio ${reason} at ${stalledAt.toFixed(1)}s — auto-recovering…`);
          recoverAudioAt(audio, Math.max(stalledAt, st.lastGoodTime), true);
        } else {
          st.interruptedAt = Math.max(stalledAt, st.lastGoodTime);
        }
      }, STALL_WATCHDOG_MS);
    }

    audio.addEventListener('stalled', () => armStallWatchdog('stalled'));
    audio.addEventListener('waiting', () => armStallWatchdog('waiting'));

    audio.addEventListener('playing', () => {
      const st = getAudioResumeState(audio);
      clearAudioWatchdogs(audio);
      st.recovering = false;
    });

    /* ── Network / Media error recovery ── */
    audio.addEventListener('error', () => {
      const st = getAudioResumeState(audio);
      if (st.resettingBuffer) return; /* ignore synthetic flush from releaseAudioBuffer */

      clearAudioWatchdogs(audio);
      const resumeAt = Math.max(audio.currentTime || 0, st.lastGoodTime || 0);
      if (resumeAt > 2) st.interruptedAt = resumeAt;

      console.warn('[Playback] Audio error event', {
        title: songs[idx]?.title,
        code: audio.error?.code,
        resumeAt: resumeAt.toFixed(1),
        retryCount: st.retryCount,
      });

      if (
        audio === pbState.nodes[pbState.index] &&
        st.wasPlaying &&
        navigator.onLine &&
        st.retryCount < MAX_STREAM_RETRIES
      ) {
        st.retryCount++;
        const delayMs = 1200 * st.retryCount;
        st.retryTimer = setTimeout(() => {
          st.retryTimer = null;
          if (audio === pbState.nodes[pbState.index] && st.wasPlaying) {
            recoverAudioAt(audio, resumeAt, true);
          }
        }, delayMs);
      }
    });

    /* ── Eviction / unexpected source reset detection ── */
    audio.addEventListener('emptied', () => {
      const st = getAudioResumeState(audio);
      if (st.resettingBuffer || st.recovering) return;
      if (st.lastGoodTime > 3 && !audio.ended) {
        st.interruptedAt = st.lastGoodTime;
        console.warn(`[Recovery] Media pipeline emptied mid-track — preserved resume position ${st.lastGoodTime.toFixed(1)}s.`);
      }
    });

    /* ────────────────────────────────────────────────
       'pause' event
       Clear the now-playing indicator, but NOT if this audio is the
       fading-out half of an active crossfade — it gets paused naturally
       by the browser when it reaches the end of the file.
    ──────────────────────────────────────────────── */
    audio.addEventListener('pause', () => {
      const st = getAudioResumeState(audio);
      clearAudioWatchdogs(audio);
      if (!st.recovering && !audio.error && !audio.ended) {
        if (audio.currentTime > 0.5) st.lastGoodTime = audio.currentTime;
        st.wasPlaying = false;
      }

      /* ── Bug 2 fix: suppress flicker during intentional transitions ──────
         If a programmatic next/prev/seek operation triggered this pause as a
         side-effect, do NOT update playbackState to 'paused' — the incoming
         track's 'play' event will set it to 'playing' within milliseconds.
         Only set 'paused' for genuine user-initiated pause actions.
      ──────────────────────────────────────────────────────────────────── */
      if ('mediaSession' in navigator && !_intentionalTransition) {
        navigator.mediaSession.playbackState = 'paused';
      }

      /* ── Keep Android's MediaSession alive while paused ─────────────────
         Android will kill a paused session after ~60 s.  Push position state
         immediately so the lock-screen seek bar is accurate, then start the
         30 s heartbeat that re-asserts the session before Android's timer
         expires.  The heartbeat is cancelled as soon as playback resumes.
         We only do this if the pause is a genuine user pause — not the
         fading-out half of an active crossfade (that track will fire 'ended'
         very shortly and naturally release the lock). ── */
      const pairAtPause = activeCrossfadePair;
      if (!pairAtPause || pairAtPause.from !== audio) {
        _syncPositionState(audio);
        _startMediaSessionHeartbeat();
      }

      setTimeout(() => {
        /* Don't steal the highlight from the incoming track mid-crossfade */
        if (pairAtPause && pairAtPause.from === audio) return;

        /* Don't clear if the queue stopped cleanly at the last song — we want
           to keep the final card highlighted so the user knows where they are. */
        if (_stoppingAtQueueEnd) {
          _stoppingAtQueueEnd = false; /* reset after consuming */
          return;
        }

        /* Don't clear if another track is already playing (e.g. next song
           started playing before this pause event resolved) */
        for (const other of globalAudioRegistry) {
          if (other !== audio && !other.paused) return;
        }

        if (audio.ended || audio.paused) setNowPlaying(null);
      }, 50);
    });

    /* ────────────────────────────────────────────────
       'timeupdate' event — Spotify-style crossfade
       Fires many times per second; we only act once per play-through.

       ACTIVE-QUEUE GUARD:
         Before starting a crossfade, verify that this batch (audioNodes)
         is still the active queue (audioNodes === pbState.nodes).
         If the user has since loaded a different queue (Search results
         replaced by Shuffle, or Recently Released is background), this
         batch must NOT advance playback — that is for the active batch only.

         Without this guard, a background section's timeupdate could:
           1. Find a nextAudio in its own batch.
           2. Call nextAudio.play().
           3. Fire the 'play' handler, which (without the pbState guard above)
              would overwrite pbState with this background batch's data.
           4. playNextSong() would then navigate within the wrong queue.
           5. After the last song in that batch, playNextSong() falls through
              to stopPlaybackAtEnd() — but then the ORIGINAL active queue's
              last song 'ended' event ALSO fires playNextSong(), which now
              sees pbState pointing to a different batch at an arbitrary index,
              potentially wrapping back to index 0.

    ──────────────────────────────────────────────── */
    audio.addEventListener('timeupdate', () => {
      /* ── Keep lock-screen seek bar accurate while playing ── */
      if (!audio.paused) {
        _syncPositionState(audio);

        /* Record valid mid-track playback position & clear stall watchdogs */
        const st = getAudioResumeState(audio);
        if (
          !st.recovering &&
          isFinite(audio.currentTime) &&
          audio.currentTime > 0.5 &&
          (!isFinite(audio.duration) || audio.currentTime < audio.duration - 2)
        ) {
          if (Math.abs(audio.currentTime - st.lastGoodTime) > 0.2) {
            clearAudioWatchdogs(audio);
          }
          st.lastGoodTime = audio.currentTime;
          if (Math.abs(audio.currentTime - st.progressAnchorTime) >= 2) {
            st.retryCount = 0;
            st.progressAnchorTime = audio.currentTime;
          }
        }
      }

      if (crossfadeTriggered) return;
      if (!audio.duration || !isFinite(audio.duration)) return;

      const remaining = audio.duration - audio.currentTime;
      if (remaining > CROSSFADE_DURATION) return;

      /* ── ACTIVE-QUEUE GUARD ──────────────────────────────────────────
         Only fire a crossfade if this batch is the currently active queue.
         A background section (Recently Released, old search) must NOT
         trigger a crossfade — that would replace the active queue.
      ──────────────────────────────────────────────────────────────── */
      if (audioNodes !== pbState.nodes) {
        /* This batch is no longer the active queue — suppress crossfade. */
        crossfadeTriggered = true; /* mark so we don't keep checking */
        if (PLAYBACK_DEBUG) {
          console.debug('[Crossfade] SUPPRESSED — batch is not the active queue', {
            title: songs[idx]?.title,
            remaining: remaining.toFixed(2),
            activeBatchFirstSong: pbState.queue[0]?.title,
          });
        }
        return;
      }

      /* ── playbackQueueFinished guard ─────────────────────────────────
         If the queue has been explicitly finished (final song completed),
         do not start another crossfade.
      ──────────────────────────────────────────────────────────────── */
      if (playbackQueueFinished) {
        crossfadeTriggered = true;
        if (PLAYBACK_DEBUG) {
          console.debug('[Crossfade] SUPPRESSED — playbackQueueFinished is true', {
            title: songs[idx]?.title,
          });
        }
        return;
      }

      /* Find next playable track */
      let nextAudio = null;
      let nextIdx = -1;
      for (let n = idx + 1; n < audioNodes.length; n++) {
        if (audioNodes[n]) { nextAudio = audioNodes[n]; nextIdx = n; break; }
      }

      /* ── Final track guard ───────────────────────────────────────────
         No next track exists — this IS the final song.
         Let it finish naturally; do NOT crossfade or restart.
      ──────────────────────────────────────────────────────────────── */
      if (!nextAudio) {
        if (PLAYBACK_DEBUG) {
          console.debug('[Crossfade] Final track — no crossfade', {
            title: songs[idx]?.title,
            remaining: remaining.toFixed(2),
            queueLength: audioNodes.length,
          });
        }
        return; /* last track — let it finish naturally */
      }

      crossfadeTriggered = true;

      const fadeDurationMs = remaining * 1000;

      if (PLAYBACK_DEBUG) {
        console.debug('[Crossfade] Starting crossfade', {
          from: songs[idx]?.title,
          to: songs[nextIdx]?.title,
          remaining: remaining.toFixed(2),
          fadeDurationMs,
        });
      }

      /* Register the pair BEFORE calling nextAudio.play() */
      activeCrossfadePair = { from: audio, to: nextAudio };

      scrollToCard(nextAudio);

      /* Start next track silently — it's already buffered */
      resetAudioResumeState(nextAudio);
      nextAudio.volume = 0;
      nextAudio.currentTime = 0;
      nextAudio.play().catch(err => console.warn('[Crossfade] Autoplay blocked:', err));

      /* Parallel volume ramps — current fades out, next fades in */
      rampVolume(audio, 1, 0, fadeDurationMs);
      rampVolume(nextAudio, 0, 1, fadeDurationMs);

      console.info(`[Crossfade] Overlapping ${remaining.toFixed(1)}s window started.`);
    });

    /* ────────────────────────────────────────────────
       'ended' event
       • Clears activeCrossfadePair when the fading-out track finishes.
       • Fallback auto-advance if crossfade never fired (short clip / seek
         to end / browser didn't know duration until it was too late).

       ACTIVE-QUEUE GUARD:
         Only call playNextSong() if this batch is still the active queue.
         A background section's 'ended' event must NOT advance the active
         queue — it has nothing to do with it.
    ──────────────────────────────────────────────── */
    audio.addEventListener('ended', () => {
      if (PLAYBACK_DEBUG) {
        console.debug('[Playback] ended event fired', {
          action: 'ended',
          title: songs[idx]?.title,
          songId: songs[idx]?.id ?? songs[idx]?._id,
          batchIndex: idx,
          queueLength: audioNodes.length,
          pbStateIndex: pbState.index,
          isActiveBatch: audioNodes === pbState.nodes,
          crossfadeTriggered,
          currentTime: audio.currentTime,
          duration: audio.duration,
        });
      }

      /* Release the crossfade lock so normal enforcement resumes */
      if (activeCrossfadePair && activeCrossfadePair.from === audio) {
        activeCrossfadePair = null;

        if (PLAYBACK_DEBUG) {
          console.debug('[Crossfade] Crossfade pair cleared (fading-out track ended)', {
            title: songs[idx]?.title,
          });
        }
      }

      /* Track completed naturally — clear saved mid-track resume position */
      resetAudioResumeState(audio);

      /* Stop the heartbeat — a new one will start if the next track pauses */
      _stopMediaSessionHeartbeat();

      if (crossfadeTriggered) {
        if (PLAYBACK_DEBUG) {
          console.debug('[Playback] ended — crossfade already handled transition, skipping playNextSong()');
        }
        /* Free the finished track's RAM buffer & restore its volume/speaker icon */
        setTimeout(() => releaseAudioBuffer(audio), 250);
        return; /* crossfade handled the transition */
      }

      /* ── ACTIVE-QUEUE GUARD ──────────────────────────────────────────
         Only advance the queue if this batch is the active one.
         If this batch has been superseded (user loaded Search after
         Recently Released was playing), its 'ended' event must NOT call
         playNextSong() — that would navigate within the wrong queue.
      ──────────────────────────────────────────────────────────────── */
      if (audioNodes !== pbState.nodes) {
        if (PLAYBACK_DEBUG) {
          console.warn('[Playback] ended — IGNORED (batch is not active queue)', {
            title: songs[idx]?.title,
            activeBatchFirstSong: pbState.queue[0]?.title,
          });
        }
        return;
      }

      if (PLAYBACK_DEBUG) {
        console.debug('[Playback] ended — calling playNextSong()', {
          title: songs[idx]?.title,
          nextIndex: pbState.index + 1,
          queueLength: pbState.nodes.length,
        });
      }

      /* Fallback: delegate to the central playback engine.
         This is the key unification point — "song ends naturally" and
         "user taps Android/Bluetooth Next" both call the same playNextSong(),
         so there is only one navigation system for both paths. */
      playNextSong();
    });
  });
}

/* ── Deferred next-track preload helper ─────────────── */
/**
 * Waits until `currentAudio` fires 'canplaythrough' — the browser's signal
 * that it has buffered enough of the current track to play without stalling —
 * then silently pre-buffers the next track by switching it to preload="auto".
 *
 * This prevents the preload from competing for bandwidth with the track that
 * is actively streaming and buffering.
 *
 * @param {HTMLAudioElement}         currentAudio  The track currently playing
 * @param {number}                   idx           Its index in audioNodes
 * @param {(HTMLAudioElement|null)[]} audioNodes   The full section batch
 * @param {() => void}               onScheduled  Callback when preload starts
 */
function scheduleNextPreload(currentAudio, idx, audioNodes, onScheduled) {
  /* Find the next audio node */
  let nextAudio = null;
  for (let n = idx + 1; n < audioNodes.length; n++) {
    if (audioNodes[n]) { nextAudio = audioNodes[n]; break; }
  }
  if (!nextAudio) return; /* nothing to preload */
  if (nextAudio.preload === 'auto') return; /* already scheduled */

  function startPreload() {
    if (nextAudio.preload === 'auto') return; /* guard against double-call */
    nextAudio.preload = 'auto';
    nextAudio.load();
    onScheduled?.();
    console.info(
      '[Preload] Buffering next track (deferred after canplaythrough):',
      nextAudio.querySelector('source')?.src || '—'
    );
  }

  /* If already fully buffered or past the readiness threshold, go immediately */
  if (currentAudio.readyState >= HTMLMediaElement.HAVE_ENOUGH_DATA) {
    startPreload();
    return;
  }

  /* Otherwise wait for the 'canplaythrough' event */
  currentAudio.addEventListener('canplaythrough', startPreload, { once: true });
}

/* =====================================================
   MEDIA SESSION & PLAYBACK ENGINE

   Single source of truth for Previous / Next navigation.
   Used by: Media Session API (Android notification, lock screen,
   Chrome mini-player), Bluetooth / headset controls,
   and the audio.ended fallback (natural song completion).

   Architecture:

                    playPreviousSong()     playNextSong()
                           ^                    ^
            _______________| ___________________|
           |                |         |         |
     Website Prev    MS prev  Website Next  MS next
     (future)         track   (future)      track
                        |                    |
                   Android /           Android /
                   Bluetooth           Bluetooth
   ===================================================== */

/**
 * Sentinel: tracks the last song key passed to updateMediaSessionMeta.
 * Prevents redundant MediaMetadata creation (e.g. during crossfade ticks)
 * which can cause Android's notification slot to drop the session.
 * Reset to null whenever playback stops or a new queue is loaded.
 */
let _lastMediaSessionSongKey = null;

/**
 * Interval ID for the MediaSession keep-alive heartbeat.
 * While paused, Android will kill the MediaSession after ~60 s unless the
 * session is periodically re-asserted.  This heartbeat fires every 30 s to
 * refresh metadata + position + playbackState, resetting Android's timer.
 * Cleared while playing (not needed) and on page unload.
 */
let _mediaSessionHeartbeatId = null;

/** Start (or restart) the paused-session heartbeat. */
function _startMediaSessionHeartbeat() {
  _stopMediaSessionHeartbeat();
  if (!('mediaSession' in navigator)) return;

  _mediaSessionHeartbeatId = setInterval(() => {
    if (!('mediaSession' in navigator)) return;
    const audio = pbState.nodes[pbState.index];
    const song = pbState.queue[pbState.index];

    /* Only keep-alive while actually paused — stop if it somehow resumed */
    if (audio && !audio.paused) { _stopMediaSessionHeartbeat(); return; }

    /* Re-assert playbackState (most important — this resets Android's timer) */
    navigator.mediaSession.playbackState = 'paused';

    /* Re-assert metadata so the notification card doesn't go blank */
    if (song) {
      /* Force a re-push by temporarily clearing the dedup key */
      _lastMediaSessionSongKey = null;
      updateMediaSessionMeta(song);
    }

    /* Re-assert position so Android's lock-screen seek bar stays accurate */
    if (audio && isFinite(audio.duration) && audio.duration > 0) {
      try {
        navigator.mediaSession.setPositionState({
          duration: audio.duration,
          playbackRate: audio.playbackRate || 1,
          position: audio.currentTime,
        });
      } catch { /* not supported on this platform */ }
    }

    console.debug('[MediaSession] Heartbeat — session kept alive while paused.');
  }, 30_000); /* 30 s — well within Android's ~60 s timeout */
}

/** Clear the paused-session heartbeat. */
function _stopMediaSessionHeartbeat() {
  if (_mediaSessionHeartbeatId !== null) {
    clearInterval(_mediaSessionHeartbeatId);
    _mediaSessionHeartbeatId = null;
  }
}

/**
 * Updates navigator.mediaSession.setPositionState() for the given audio node.
 * Gives Android the seek position and duration so it keeps the session alive
 * and renders an accurate lock-screen seek bar.
 * Safe to call on platforms that don't support setPositionState.
 *
 * @param {HTMLAudioElement} audio
 */
function _syncPositionState(audio) {
  if (!('mediaSession' in navigator) || !audio) return;
  if (!isFinite(audio.duration) || audio.duration <= 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: audio.duration,
      playbackRate: audio.playbackRate || 1,
      position: Math.min(audio.currentTime, audio.duration),
    });
  } catch { /* setPositionState not supported — silently skip */ }
}

/**
 * Updates the OS / browser media notification card with title, artist,
 * album, and artwork for the currently-playing song.
 * Safe to call on browsers that do not support the Media Session API.
 *
 * Only recreates MediaMetadata when the song actually changes — repeated
 * calls for the same song are no-ops.  This prevents Android from seeing
 * rapid metadata churn (e.g. crossfade auto-advance ticks) which can cause
 * the OS to silently drop the media session after ~60 seconds of being paused.
 *
 * @param {object|null|undefined} song  Raw song object from the API
 */
function updateMediaSessionMeta(song) {
  if (!('mediaSession' in navigator) || !song) return;

  /* Build a cheap identity key — title + artist is stable enough */
  const key = `${song.title || ''}|${song.artist || ''}`;
  if (key === _lastMediaSessionSongKey) return; /* same song — skip */
  _lastMediaSessionSongKey = key;

  navigator.mediaSession.metadata = new MediaMetadata({
    title: song.title || 'Unknown Title',
    artist: song.artist || 'Unknown Artist',
    album: song.album || '',
    artwork: (song.songArt && song.songArt.trim())
      ? [
        { src: song.songArt, sizes: '96x96', type: 'image/jpeg' },
        { src: song.songArt, sizes: '128x128', type: 'image/jpeg' },
        { src: song.songArt, sizes: '192x192', type: 'image/jpeg' },
        { src: song.songArt, sizes: '256x256', type: 'image/jpeg' },
        { src: song.songArt, sizes: '384x384', type: 'image/jpeg' },
        { src: song.songArt, sizes: '512x512', type: 'image/jpeg' },
      ]
      : [
        { src: 'icons/icon-192.png?v=4', sizes: '192x192', type: 'image/png' },
        { src: 'icons/icon-512.png?v=4', sizes: '512x512', type: 'image/png' },
      ],
  });
}

/**
 * Core navigation primitive used by playNextSong() and playPreviousSong().
 *
 * Cancels any active crossfade, pauses every other audio element, then
 * plays the node at `idx` in pbState.  Media Session metadata is refreshed
 * automatically via the 'play' event that fires on the audio element inside
 * wireAudioAutoplay — no duplication needed here.
 *
 * @param {number} idx  Target index in pbState.nodes / pbState.queue
 */
function playSongByIndex(idx) {
  if (idx < 0 || idx >= pbState.nodes.length) return;

  const audio = pbState.nodes[idx];

  if (!audio) {
    /* This slot has no audio preview — skip forward to the next playable song.
       If no playable slot exists beyond idx, stop cleanly at end of queue. */
    let next = null;
    for (let n = idx + 1; n < pbState.nodes.length; n++) {
      if (pbState.nodes[n]) { next = n; break; }
    }
    if (next !== null) {
      playSongByIndex(next);
    } else {
      stopPlaybackAtEnd();
    }
    return;
  }

  /* ── User-initiated playback: reset the queue-finished flag ─────────────
     playSongByIndex is called when the user explicitly selects a song,
     or when playNextSong / playPreviousSong advances the queue naturally.
     In both cases the queue is active so we clear the finished sentinel.
  ──────────────────────────────────────────────────────────────────────── */
  playbackQueueFinished = false;

  if (PLAYBACK_DEBUG) {
    console.debug('[Playback] playSongByIndex()', {
      idx,
      title: pbState.queue[idx]?.title,
      queueLength: pbState.nodes.length,
      playbackQueueFinished,
    });
  }

  /* Reset crossfade sentinel so the global enforcer works normally */
  activeCrossfadePair = null;

  /* ── Bug 2 fix: mark transition as intentional before pausing old track ──
     The pause events fired on other nodes during the transition below are
     programmatic side-effects — not genuine user pauses.  Setting this flag
     prevents the pause handler from briefly setting playbackState = 'paused'
     and causing the OS notification to flicker.
  ──────────────────────────────────────────────────────────────────────── */
  _beginIntentionalTransition();

  /* Pause everything else in the global registry */
  for (const node of globalAudioRegistry) {
    if (node !== audio && !node.paused) node.pause();
  }

  /* Update index first so pbState is already correct when the synchronous
     'play' event fires (behaviour varies across browser engines) */
  pbState.index = idx;
  resetAudioResumeState(audio);
  audio.volume = 1;
  /* Initialise loading for preload="none" elements that haven't started yet */
  if (audio.readyState < HTMLMediaElement.HAVE_METADATA) audio.load();
  audio.currentTime = 0;
  audio.play().catch(err => console.warn('[Engine] play blocked:', err));

  /* Scroll the song card into view */
  const ci = audio.dataset.cardIndex;
  const grid = String(ci).startsWith('recent-') ? recentGrid : resultsGrid;
  const card = grid.querySelector(`.song-card[data-card-index="${ci}"]`);
  if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/**
 * Stops playback cleanly when the final song in the queue finishes.
 *
 * - Pauses the current audio (it has already ended naturally, but we also call
 *   this from Media Session Next when already on the last track).
 * - Keeps the song card highlighted so the user knows where they were.
 * - Sets MediaSession playbackState to "none" so the OS notification does not
 *   show the song as still playing.
 * - Stops the keep-alive heartbeat (no longer needed).
 */
function stopPlaybackAtEnd() {
  const audio = pbState.nodes[pbState.index];

  /* ── Mark queue as finished ───────────────────────────────────────────────
     Set BEFORE pausing so that the 'pause' event's side-effects see the
     correct state.  This sentinel blocks any automatic playback advance until
     the user explicitly starts a new song / shuffle / search.
  ──────────────────────────────────────────────────────────────────────── */
  playbackQueueFinished = true;

  /* Clear crossfade state — the queue is done */
  activeCrossfadePair = null;

  /* Tell the pause event's 50 ms timer to preserve the now-playing card */
  _stoppingAtQueueEnd = true;

  if (audio && !audio.paused) audio.pause();

  _stopMediaSessionHeartbeat();

  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'none';
  }

  /* Safety net: clear the sentinel after 100 ms in case the browser did not
     fire a 'pause' event (some browsers skip it when the track ended naturally
     via the 'ended' event).  The pause handler consumes and clears the flag
     in its own 50 ms timer; this ensures it never stays stale. */
  setTimeout(() => { _stoppingAtQueueEnd = false; }, 100);

  if (PLAYBACK_DEBUG) {
    console.debug('[Playback] stopPlaybackAtEnd()', {
      title: pbState.queue[pbState.index]?.title,
      index: pbState.index,
      queueLength: pbState.nodes.length,
      playbackQueueFinished,
    });
  }

  console.info('[Engine] End of queue — playback stopped (no loop).');
}

/**
 * Navigates to the next playable song in the current pbState queue.
 *
 * Behaviour:
 *  - Searches forward from the current index.
 *  - Skips null entries (songs without an audio preview URL).
 *  - If already at the last song, stops playback via stopPlaybackAtEnd()
 *    rather than wrapping around to the first song.
 *
 * Used by: Media Session nexttrack, Bluetooth/headset next button,
 *          audio.ended fallback (natural song completion).
 */
function playNextSong() {
  if (pbState.nodes.length === 0) return;

  /* ── playbackQueueFinished guard ─────────────────────────────────────────
     If the queue was already stopped at the end, do not automatically
     restart it.  This guard is for automatic advances only — user-initiated
     play (clicking a song) resets playbackQueueFinished via playSongByIndex.
  ──────────────────────────────────────────────────────────────────────── */
  if (playbackQueueFinished) {
    if (PLAYBACK_DEBUG) {
      console.debug('[Playback] playNextSong() — suppressed (playbackQueueFinished is true)');
    }
    return;
  }

  if (PLAYBACK_DEBUG) {
    console.debug('[Playback] playNextSong()', {
      currentIndex: pbState.index,
      queueLength: pbState.nodes.length,
      currentTitle: pbState.queue[pbState.index]?.title,
    });
  }

  /* Scan forward from current position */
  for (let n = pbState.index + 1; n < pbState.nodes.length; n++) {
    if (pbState.nodes[n]) { playSongByIndex(n); return; }
  }

  /* Reached the end of the queue — stop cleanly; do NOT wrap to the first song */
  stopPlaybackAtEnd();
}

/**
 * Navigates to the previous song in the current pbState queue.
 *
 * Behaviour (matches Spotify / Apple Music standard):
 *  - If the current song has played for MORE than 3 seconds → restart it.
 *  - Otherwise → navigate to the previous playable song.
 *  - If already at the first song → seek to 0 but do NOT wrap to the last song
 *    and do NOT restart if the song was paused at the end of the queue.
 *
 * Used by: Media Session previoustrack, Bluetooth/headset previous button.
 */
function playPreviousSong() {
  if (pbState.nodes.length === 0) return;

  const current = pbState.nodes[pbState.index];

  /* Standard '>3 s played → restart' behaviour (Spotify / Apple Music) */
  if (current && current.currentTime > 3) {
    resetAudioResumeState(current);
    current.currentTime = 0;
    /* Only resume if it was already playing — don't force-play a paused track */
    if (!current.paused) {
      /* Already playing — currentTime reset is sufficient */
    } else {
      current.play().catch(err => console.warn('[Prev] play blocked:', err));
    }
    return;
  }

  /* Scan backward for the previous playable song */
  for (let n = pbState.index - 1; n >= 0; n--) {
    if (pbState.nodes[n]) { playSongByIndex(n); return; }
  }

  /* Already at the first song — seek to 0; do NOT wrap to the last song.
     If the song is paused (e.g. user pressed Prev after the queue stopped at
     the end and then pressed Prev to go back), restart it so they can hear it. */
  if (current) {
    resetAudioResumeState(current);
    current.currentTime = 0;
    /* Resume only if it was already playing; if it was paused at end-of-queue,
       start it so the user gets feedback that they are at the first song. */
    if (current.paused) {
      current.play().catch(err => console.warn('[Prev] play blocked:', err));
    }
  }
}

/**
 * Registers all Media Session action handlers once on page load.
 *
 * Design:
 *  - Handlers close over pbState (a mutable OBJECT, not primitives) so they
 *    always operate on the current queue — no stale closures possible.
 *  - Re-registration is NOT needed when the queue changes; pbState is mutated
 *    in place by the wireAudioAutoplay 'play' event handler.
 *  - Uses progressive enhancement: no-op on browsers without Media Session.
 *  - 'seekto' is wrapped in try/catch — not all platforms expose it.
 *
 * Covers:
 *   Android notification drawer  →  previoustrack / nexttrack
 *   Android lock screen          →  previoustrack / nexttrack
 *   Chrome mini-player bar       →  previoustrack / nexttrack
 *   Bluetooth / headset buttons  →  previoustrack / nexttrack
 *   Other OS media controls      →  previoustrack / nexttrack
 *
 * iOS note:
 *   Safari on iOS will show seekbackward/seekforward buttons on the lock
 *   screen INSTEAD OF previoustrack/nexttrack when both sets of handlers
 *   are registered.  To get Prev/Next on iOS, seekbackward and seekforward
 *   must be explicitly set to null.  On Android/Chrome we register them
 *   normally so the scrub buttons appear in car / notification controls.
 */
function initMediaSession() {
  if (!('mediaSession' in navigator)) return;

  /* ── Set an explicit initial state immediately. ──────────────────────────
   * Android requires playbackState to be set BEFORE the first play event;
   * without this the OS treats the session as uninitialised and will kill
   * it after ~60 s of the app being paused / backgrounded.
   * ──────────────────────────────────────────────────────────────────────── */
  navigator.mediaSession.playbackState = 'paused';

  /* ── Detect iOS Safari ───────────────────────────────────────────────────
   * Used to decide whether to register or suppress seek handlers.
   * We test for the presence of the 'standalone' property on navigator
   * (only defined in iOS Safari / WKWebView) combined with the user-agent
   * string to avoid false positives from desktop Safari.
   * ──────────────────────────────────────────────────────────────────────── */
  const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) &&
    !window.MSStream; /* exclude IE11 on Windows Phone */

  /* ── play ── */
  navigator.mediaSession.setActionHandler('play', async () => {
    const audio = pbState.nodes[pbState.index];
    if (audio) {
      try { await resumeOrPlayAudio(audio); } catch { /* autoplay blocked — ignore */ }
    }
  });

  /* ── pause ── */
  navigator.mediaSession.setActionHandler('pause', () => {
    const audio = pbState.nodes[pbState.index];
    if (audio && !audio.paused) audio.pause();
  });

  /* ── stop — pause and rewind ── */
  navigator.mediaSession.setActionHandler('stop', () => {
    const audio = pbState.nodes[pbState.index];
    if (audio) { audio.pause(); audio.currentTime = 0; }
    _stopMediaSessionHeartbeat();
  });

  /* ── previoustrack — single source of truth ── */
  navigator.mediaSession.setActionHandler('previoustrack', () => {
    if (PLAYBACK_DEBUG) {
      console.debug('[MediaSession] previoustrack triggered', {
        currentIndex: pbState.index,
        queueLength: pbState.nodes.length,
        currentTitle: pbState.queue[pbState.index]?.title,
      });
    }
    /* Previous always works — user can go back even after queue ends */
    playPreviousSong();
  });

  /* ── nexttrack — single source of truth ── */
  navigator.mediaSession.setActionHandler('nexttrack', () => {
    if (PLAYBACK_DEBUG) {
      console.debug('[MediaSession] nexttrack triggered', {
        currentIndex: pbState.index,
        queueLength: pbState.nodes.length,
        currentTitle: pbState.queue[pbState.index]?.title,
        playbackQueueFinished,
      });
    }
    /* If already at end, do nothing — do NOT wrap to first song */
    if (playbackQueueFinished) return;
    playNextSong();
  });

  /* ── seekto — progress-bar scrubbing (Android/Chrome) ── */
  try {
    navigator.mediaSession.setActionHandler('seekto', details => {
      const audio = pbState.nodes[pbState.index];
      if (audio && details.seekTime != null) {
        audio.currentTime = details.seekTime;
      }
    });
  } catch { /* seekto not supported on this platform — silently skip */ }

  /* ── seekbackward / seekforward ─────────────────────────────────────────
   * iOS Safari:  set both to null so the OS shows Prev/Next instead of
   *              the 10-second seek buttons on the lock screen.
   * Android / all other platforms: register real handlers so Android
   *              notification / car controls get seek scrub support.
   * ──────────────────────────────────────────────────────────────────────── */
  const SEEK_STEP = 10; /* seconds — matches iOS default seek increment */

  if (isIOS) {
    /* Explicitly null out seek handlers so iOS shows Prev/Next */
    try { navigator.mediaSession.setActionHandler('seekbackward', null); } catch { /* ok */ }
    try { navigator.mediaSession.setActionHandler('seekforward', null); } catch { /* ok */ }
    console.info('[MediaSession] iOS detected — seek handlers suppressed; Prev/Next enabled.');
  } else {
    /* Android / Desktop Chrome — register seek scrub handlers */
    try {
      navigator.mediaSession.setActionHandler('seekbackward', (details) => {
        const audio = pbState.nodes[pbState.index];
        if (!audio) return;
        /* Bug 2 fix: mark as intentional so seek-triggered pause events
           don't flicker the notification to 'paused'. */
        _beginIntentionalTransition();
        const step = (details && details.seekOffset != null) ? details.seekOffset : SEEK_STEP;
        audio.currentTime = Math.max(0, audio.currentTime - step);
      });
    } catch { /* not supported — silently skip */ }

    try {
      navigator.mediaSession.setActionHandler('seekforward', (details) => {
        const audio = pbState.nodes[pbState.index];
        if (!audio) return;
        /* Bug 2 fix: mark as intentional so seek-triggered pause events
           don't flicker the notification to 'paused'. */
        _beginIntentionalTransition();
        const step = (details && details.seekOffset != null) ? details.seekOffset : SEEK_STEP;
        const max = isFinite(audio.duration) ? audio.duration : Infinity;
        audio.currentTime = Math.min(max, audio.currentTime + step);
      });
    } catch { /* not supported — silently skip */ }

    console.info('[MediaSession] seekbackward / seekforward handlers registered (Android/Desktop).');
  }

  /* ── visibilitychange — keep playbackState accurate on background/foreground ──
   * When the page hides (screen locks, app backgrounded) or reappears,
   * re-sync playbackState from the actual audio element so the OS notification
   * and Bluetooth controls see the correct state.
   * This prevents Android from culling the session during the hidden phase.
   * ──────────────────────────────────────────────────────────────────────── */
  document.addEventListener('visibilitychange', () => {
    if (!('mediaSession' in navigator)) return;
    const audio = pbState.nodes[pbState.index];
    const song = pbState.queue[pbState.index];
    if (!audio) return;

    const isPaused = audio.paused;

    /* Re-assert the correct playbackState when the page becomes visible again
     * (handles the case where the OS reset it while hidden). */
    navigator.mediaSession.playbackState = isPaused ? 'paused' : 'playing';

    /* Re-push metadata — Android may have dropped the notification while hidden */
    if (song) {
      _lastMediaSessionSongKey = null; /* force re-push */
      updateMediaSessionMeta(song);
    }

    /* Re-sync seek bar position */
    _syncPositionState(audio);

    /* If page became visible and audio is paused, restart heartbeat to stay alive.
       If audio is playing, make sure heartbeat is off (not needed while playing). */
    if (document.visibilityState === 'visible') {
      if (isPaused) {
        _startMediaSessionHeartbeat();
      } else {
        _stopMediaSessionHeartbeat();
      }
    }

    console.debug(
      '[MediaSession] visibilitychange →', document.visibilityState,
      '— playbackState re-synced to:', navigator.mediaSession.playbackState
    );
  });

  /* ── Page Lifecycle API: freeze / resume (Chrome for Android) ───────────
   * 'freeze'  fires when Chrome moves the page into the Frozen lifecycle
   *            state (typically after being backgrounded for several minutes).
   * 'resume'  fires when Chrome brings a frozen page back to active.
   * Re-syncing playbackState on resume ensures Bluetooth / notification
   * controls still work after the page has been frozen and thawed.
   * ──────────────────────────────────────────────────────────────────────── */
  window.addEventListener('freeze', () => {
    if (!('mediaSession' in navigator)) return;
    const audio = pbState.nodes[pbState.index];
    const song = pbState.queue[pbState.index];
    /* Ensure playbackState is correct before the page is frozen */
    navigator.mediaSession.playbackState = (!audio || audio.paused) ? 'paused' : 'playing';
    /* Push one last metadata + position refresh before the page freezes */
    if (song) { _lastMediaSessionSongKey = null; updateMediaSessionMeta(song); }
    if (audio) _syncPositionState(audio);
    console.debug('[MediaSession] Page freeze — playbackState:', navigator.mediaSession.playbackState);
  });

  window.addEventListener('resume', () => {
    if (!('mediaSession' in navigator)) return;
    const audio = pbState.nodes[pbState.index];
    const song = pbState.queue[pbState.index];
    const isPaused = !audio || audio.paused;
    navigator.mediaSession.playbackState = isPaused ? 'paused' : 'playing';
    /* Re-push everything on resume so the notification card is complete */
    if (song) { _lastMediaSessionSongKey = null; updateMediaSessionMeta(song); }
    if (audio) _syncPositionState(audio);
    /* Restart heartbeat if still paused after thaw */
    if (isPaused) _startMediaSessionHeartbeat();
    else _stopMediaSessionHeartbeat();
    console.debug('[MediaSession] Page resume — playbackState re-synced to:', navigator.mediaSession.playbackState);
  });

  /* ── Cleanup on page unload ─────────────────────────────────────────────
   * Clear the heartbeat interval if the user navigates away, so no orphaned
   * intervals are left running in the background.
   * ──────────────────────────────────────────────────────────────────────── */
  window.addEventListener('pagehide', () => {
    _stopMediaSessionHeartbeat();
  });

  console.info('[MediaSession] Initialised — isIOS:', isIOS);
}

/* ── UI state manager ───────────────────────────── */
function showState(state) {
  loadingState.classList.add('d-none');
  errorState.classList.add('d-none');
  emptyState.classList.add('d-none');
  resultsWrapper.classList.add('d-none');

  if (state === 'loading') loadingState.classList.remove('d-none');
  if (state === 'error') errorState.classList.remove('d-none');
  if (state === 'empty') emptyState.classList.remove('d-none');
  if (state === 'results') resultsWrapper.classList.remove('d-none');
}

function setStatus(msg, count = null) {
  statusBar.classList.remove('d-none');
  statusText.textContent = msg;
  if (count !== null) {
    resultCount.textContent = `${count} result${count !== 1 ? 's' : ''}`;
    resultCount.style.display = 'inline-block';
  } else {
    resultCount.style.display = 'none';
  }
}

/* ── Helpers ─────────────────────────────────────── */
function normalize(str = '') {
  return str.trim().toLowerCase();
}

function escHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escAttr(str = '') {
  return String(str).replace(/"/g, '&quot;');
}

function isValidAudioUrl(url = '') {
  if (!url || url.trim() === '') return false;
  return url.trim().startsWith('http');
}

/* ── Download ─────────────────────────────────────── */


/**
 * Streams the audio file chunk-by-chunk via the Fetch API, updating the
 * button with live download progress.  Once all bytes are received a blob
 * URL is created and an invisible anchor click triggers the browser's native
 * Save-As dialog — the correct cross-origin-safe approach, because Chrome 65+
 * ignores the `download` attribute on cross-origin <a> tags.
 *
 * Progress display:
 *   • When the server sends Content-Length → shows "34%" style progress.
 *   • When Content-Length is absent       → shows "1.2 MB" received so far.
 *
 * @param {string}      url       Remote audio URL
 * @param {string}      filename  Desired local filename
 * @param {HTMLElement} btn       Download button (its label is updated live)
 */

async function downloadSong(url, filename, btn) {
  const original = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<i class="bi bi-arrow-down-circle me-2"></i>0%';

  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    /* Read total size from the response headers (may not always be present) */
    const contentLength = response.headers.get('Content-Length');
    const total = contentLength ? parseInt(contentLength, 10) : 0;

    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;

    /* Stream body and update button label in real time */
    while (true) { // eslint-disable-line no-constant-condition
      const { done, value } = await reader.read();
      if (done) break;

      chunks.push(value);
      received += value.length;

      if (total > 0) {
        const pct = Math.min(Math.round((received / total) * 100), 99);
        btn.innerHTML = `<i class="bi bi-arrow-down-circle me-2"></i>${pct}%`;
      } else {
        const mb = (received / (1024 * 1024)).toFixed(1);
        btn.innerHTML = `<i class="bi bi-arrow-down-circle me-2"></i>${mb} MB`;
      }
    }

    /* All bytes received — assemble into a blob and trigger Save-As */
    const blob = new Blob(chunks, { type: 'audio/mpeg' });
    const blobUrl = URL.createObjectURL(blob);

    const anchor = document.createElement('a');
    anchor.href = blobUrl;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);

    /* Release the object URL after the browser has had time to use it */
    setTimeout(() => URL.revokeObjectURL(blobUrl), 15_000);

    btn.innerHTML = '<i class="bi bi-check-circle-fill me-2"></i>Done ✓';
    btn.style.color = '#22c55e';
    btn.style.borderColor = '#22c55e';
    btn.style.background = 'rgba(34,197,94,.1)';

  } catch (err) {
    console.error('Download failed:', err);
    btn.innerHTML = '<i class="bi bi-x-circle me-2"></i>Failed';
    btn.style.color = '#ef4444';
    btn.style.borderColor = '#ef4444';

  } finally {
    setTimeout(() => {
      btn.innerHTML = original;
      btn.disabled = false;
      btn.style.color = '';
      btn.style.borderColor = '';
      btn.style.background = '';
    }, 2500);
  }
}


/* =====================================================
   FAVOURITES MODULE  (v3 — with Offline Playback)
   Self-contained; reads/writes localStorage.
   Injects heart buttons + offline-status badges after every card-build cycle.

   Offline strategy:
     • When a song is ADDED to Favourites — if it has a valid audio URL, we
       ask the Service Worker to fetch and store the audio in the dedicated
       "sjrmusic-offline-favs" Cache Storage.  The user sees a pulsing
       "Saving offline…" badge, then a green "Available offline" badge.
     • When a song is REMOVED from Favourites — we ask the Service Worker to
       delete its audio from the cache.  The badge disappears.
     • On playback — sw.js checks the offline-favs cache BEFORE applying the
       audio bypass pattern, so cached audio plays without any network request.
   ===================================================== */

(function initFavourites() {

  const LS_KEY = 'sjrmusic_favourites';

  /* ── LocalStorage helpers ────────────────────── */

  /** Returns the saved favourites array (array of song objects). */
  function loadFavs() {
    try {
      return JSON.parse(localStorage.getItem(LS_KEY)) || [];
    } catch {
      return [];
    }
  }

  /** Persists the favourites array. */
  function saveFavs(favs) {
    localStorage.setItem(LS_KEY, JSON.stringify(favs));
  }

  /**
   * Derives a stable string key for a song.
   * Uses title + artist (lowercased, trimmed) — robust enough for this dataset.
   */
  function songKey(song) {
    return `${(song.title || '').trim().toLowerCase()}|${(song.artist || '').trim().toLowerCase()}`;
  }

  /** Returns true if the song is currently favourited. */
  function isFav(song) {
    return loadFavs().some(f => songKey(f) === songKey(song));
  }

  /* ── Service Worker messaging helpers ─────────────────────────────────── */

  /**
   * Sends a message to the active Service Worker.
   * No-ops silently if there is no active SW.
   * @param {object} msg
   */
  function sendToSW(msg) {
    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage(msg);
    }
  }

  /**
   * Asks the SW to check if `url` is already cached in the offline-favs cache.
   * Returns a Promise<boolean>.
   * @param {string} url
   * @returns {Promise<boolean>}
   */
  function checkCachedBySW(url) {
    return new Promise(resolve => {
      if (!('serviceWorker' in navigator) || !navigator.serviceWorker.controller) {
        resolve(false);
        return;
      }
      const timeout = setTimeout(() => resolve(false), 3000);
      const handler = (event) => {
        if (event.data && event.data.type === 'FAV_AUDIO_STATUS' && event.data.url === url) {
          clearTimeout(timeout);
          navigator.serviceWorker.removeEventListener('message', handler);
          resolve(!!event.data.cached);
        }
      };
      navigator.serviceWorker.addEventListener('message', handler);
      sendToSW({ type: 'CHECK_FAV_AUDIO', url });
    });
  }

  /* ── In-memory cache status map ────────────────────────────────────────
   * Tracks offline-cache status of each audio URL.
   * Keys: audio URL (string).  Values: 'pending' | 'cached' | 'failed' | null
   */
  const LS_OFFLINE_KEY = 'sjrmusic_offline_favs';

  function loadOfflineMap() {
    try { return JSON.parse(localStorage.getItem(LS_OFFLINE_KEY)) || {}; }
    catch { return {}; }
  }

  function saveOfflineMap(map) {
    try { localStorage.setItem(LS_OFFLINE_KEY, JSON.stringify(map)); } catch { /* quota */ }
  }

  /** Returns the offline status for a URL: 'cached' | 'pending' | 'failed' | null */
  function getOfflineStatus(url) {
    if (!url) return null;
    return loadOfflineMap()[url] || null;
  }

  function setOfflineStatus(url, status) {
    if (!url) return;
    const map = loadOfflineMap();
    if (status === null) { delete map[url]; } else { map[url] = status; }
    saveOfflineMap(map);
  }

  /* ── Offline badge helpers ──────────────────────────────────────────────
   * status values:
   *   'pending' — pulsing spinner (audio is being fetched right now)
   *   'cached'  — green badge (ready to play without internet)
   *   'failed'  — muted badge (cache failed, network still required)
   *   null      — remove badge entirely
   */
  function setCardOfflineBadge(cardEl, status) {
    let badge = cardEl.querySelector('.fav-offline-badge');
    if (status === null) { if (badge) badge.remove(); return; }
    if (!badge) {
      badge = document.createElement('div');
      badge.className = 'fav-offline-badge';
      const host = cardEl.querySelector('.card-art-wrap') || cardEl;
      host.appendChild(badge);
    }
    badge.className = 'fav-offline-badge';
    if (status === 'pending') {
      badge.classList.add('fav-offline-pending');
      badge.innerHTML = '<span class="fav-offline-spinner"></span><span class="fav-offline-label">Saving offline…</span>';
      badge.title = 'Caching audio for offline playback…';
    } else if (status === 'cached') {
      badge.classList.add('fav-offline-cached');
      badge.innerHTML = '<i class="bi bi-wifi-off fav-offline-icon"></i><span class="fav-offline-label">Available offline</span>';
      badge.title = 'This song is saved offline — plays without internet';
    } else if (status === 'failed') {
      badge.classList.add('fav-offline-failed');
      badge.innerHTML = '<i class="bi bi-exclamation-circle fav-offline-icon"></i><span class="fav-offline-label">Offline save failed</span>';
      badge.title = 'Could not save offline — internet required to play';
    }
  }

  /** Update the offline badge on every .song-card with this audio URL. */
  function syncCardBadgesByUrl(audioUrl, status) {
    [resultsGrid, recentGrid].forEach(grid => {
      grid.querySelectorAll('.song-card').forEach(card => {
        const src = card.querySelector('source');
        if (src && src.getAttribute('src') === audioUrl) {
          setCardOfflineBadge(card, status);
        }
      });
    });
  }

  /** Update badges on all cards matching a song by favKey OR by source URL. */
  function syncCardBadgesForSong(song, status) {
    const key = songKey(song);
    [resultsGrid, recentGrid].forEach(grid => {
      grid.querySelectorAll('.song-card').forEach(card => {
        if (card.dataset.favKey === key) setCardOfflineBadge(card, status);
      });
    });
    if (song.songUrl) syncCardBadgesByUrl(song.songUrl, status);
  }

  /* ── Caching actions ────────────────────────────────────────────────────
   * Called on add/remove from favourites.  No-ops if song has no audio URL.
   */

  function cacheFavAudio(song) {
    const url = song.songUrl;
    if (!isValidAudioUrl(url)) return;
    setOfflineStatus(url, 'pending');
    syncCardBadgesForSong(song, 'pending');
    sendToSW({ type: 'CACHE_FAV_AUDIO', url });
    console.info('[Favourites] Requested offline caching for:', song.title);
  }

  function uncacheFavAudio(song) {
    const url = song.songUrl;
    if (!isValidAudioUrl(url)) return;
    setOfflineStatus(url, null);
    syncCardBadgesForSong(song, null);
    sendToSW({ type: 'REMOVE_FAV_AUDIO', url });
    console.info('[Favourites] Removed offline cache for:', song.title);
  }

  /* ── Listen for SW replies ──────────────────────────────────────────────
   * The SW sends back messages after CACHE_FAV_AUDIO / REMOVE_FAV_AUDIO.
   * Update the status map and refresh badges on all matching cards.
   */
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (!event.data) return;

      if (event.data.type === 'FAV_AUDIO_CACHED') {
        const { url, ok } = event.data;
        const status = ok ? 'cached' : 'failed';
        setOfflineStatus(url, status);
        syncCardBadgesByUrl(url, status);
        if (ok) {
          console.info('[Favourites] Audio cached — offline ready:', url);
        } else {
          console.warn('[Favourites] Audio cache failed:', url, event.data.error);
        }
      }

      if (event.data.type === 'FAV_AUDIO_REMOVED') {
        const { url } = event.data;
        setOfflineStatus(url, null);
        syncCardBadgesByUrl(url, null);
        console.info('[Favourites] Audio removed from offline cache:', url);
      }
    });
  }

  /* ── Reconcile on page load ─────────────────────────────────────────────
   * After 2 s, verify with the SW that each favourite's audio is truly in
   * the cache.  Re-caches any that are missing (e.g. after browser data clear).
   */
  async function reconcileOfflineStatus() {
    const favs = loadFavs();
    if (!favs.length) return;
    if (!('serviceWorker' in navigator)) return;
    try { await navigator.serviceWorker.ready; } catch { return; }

    for (const song of favs) {
      const url = song.songUrl;
      if (!isValidAudioUrl(url)) continue;
      const currentStatus = getOfflineStatus(url);
      checkCachedBySW(url).then(isCached => {
        if (isCached) {
          /* Confirm cached in localStorage so badge shows correctly */
          setOfflineStatus(url, 'cached');
          syncCardBadgesForSong(song, 'cached');
        } else {
          /* Not in SW cache — initiate caching */
          console.info('[Favourites] Reconcile: not cached, caching now:', song.title);
          cacheFavAudio(song);
        }
      });
    }
  }

  window.addEventListener('load', () => { setTimeout(reconcileOfflineStatus, 2000); });

  /** Adds or removes a song from favourites; returns the new state (true = added). */
  function toggleFav(song) {
    const favs = loadFavs();
    const key = songKey(song);
    const idx = favs.findIndex(f => songKey(f) === key);
    if (idx === -1) {
      favs.push(song);
      saveFavs(favs);
      cacheFavAudio(song); /* cache audio for offline playback */
      return true;  /* added */
    } else {
      favs.splice(idx, 1);
      saveFavs(favs);
      uncacheFavAudio(song); /* remove cached audio */
      return false; /* removed */
    }
  }

  /* ── Count badge on the header button ───────── */

  const favCountEl = document.getElementById('favCount');

  function refreshCountBadge() {
    const count = loadFavs().length;
    if (count > 0) {
      favCountEl.textContent = count > 99 ? '99+' : count;
      favCountEl.classList.remove('d-none');
    } else {
      favCountEl.classList.add('d-none');
    }
  }

  /* ── Heart button injection ──────────────────── */

  /**
   * Injects a heart toggle button into a song card element.
   * Called after each card is appended to a grid.
   * @param {HTMLElement} cardEl  The .song-card element
   * @param {object}      song    The raw song data object
   */
  function injectHeart(cardEl, song) {
    /* Don't double-inject */
    if (cardEl.querySelector('.btn-fav-heart')) return;

    const btn = document.createElement('button');
    btn.className = 'btn-fav-heart';
    btn.title = 'Add to favourites';
    btn.setAttribute('aria-label', 'Toggle favourite');
    btn.innerHTML = '<i class="bi bi-heart-fill"></i>';

    /* Reflect current saved state */
    if (isFav(song)) {
      btn.classList.add('is-fav');
      btn.title = 'Remove from favourites';
    }

    btn.addEventListener('click', e => {
      e.stopPropagation(); /* don't bubble to card or grids */

      const added = toggleFav(song);

      if (added) {
        btn.classList.add('is-fav', 'heart-pop');
        btn.title = 'Remove from favourites';
        btn.addEventListener('animationend', () => btn.classList.remove('heart-pop'), { once: true });
      } else {
        btn.classList.remove('is-fav');
        btn.title = 'Add to favourites';
        /* Remove offline badge immediately when song is un-favourited */
        setCardOfflineBadge(cardEl, null);
      }

      /* Keep every copy of this song's heart in sync across both grids */
      syncAllHearts(song, added);

      /* Notify the favourites view and badge to refresh */
      document.dispatchEvent(new CustomEvent('favchange'));
    });

    cardEl.appendChild(btn);

    /* Inject offline badge if song is already favourited and status is known */
    if (isFav(song) && isValidAudioUrl(song.songUrl)) {
      const status = getOfflineStatus(song.songUrl);
      if (status) setCardOfflineBadge(cardEl, status);
    }
  }

  /**
   * After toggling, sync the heart state on any duplicate cards for the same
   * song that may appear in the other grid (e.g., a recent card + a search card).
   */
  function syncAllHearts(song, isFavNow) {
    [resultsGrid, recentGrid].forEach(grid => {
      grid.querySelectorAll('.btn-fav-heart').forEach(btn => {
        const card = btn.closest('.song-card');
        if (!card) return;
        if (card.dataset.favKey === songKey(song)) {
          btn.classList.toggle('is-fav', isFavNow);
          btn.title = isFavNow ? 'Remove from favourites' : 'Add to favourites';
          /* Sync offline badge: remove when un-favourited */
          if (!isFavNow) setCardOfflineBadge(card, null);
        }
      });
    });
  }

  /* ── Observe grid mutations to inject hearts ── */
  /*
   * We use a MutationObserver on each results grid so that whenever new
   * .song-card elements are added (by renderResults or buildRecentGrid),
   * we automatically inject the heart button.  This avoids ANY modification
   * of the existing card-building functions.
   */

  function observeGrid(grid, getSong) {
    const observer = new MutationObserver(mutations => {
      mutations.forEach(mut => {
        mut.addedNodes.forEach(node => {
          if (node.nodeType !== 1) return;
          const cards = node.classList.contains('song-card')
            ? [node]
            : [...node.querySelectorAll('.song-card')];
          cards.forEach(card => {
            const song = getSong(card);
            if (!song) return;
            /* Store the key on the card so syncAllHearts can match later */
            card.dataset.favKey = songKey(song);
            injectHeart(card, song);
          });
        });
      });
    });
    observer.observe(grid, { childList: true });
    return observer;
  }

  /*
   * To get the song object for a card we match via the card heading text
   * against the allSongs / recentSongs arrays.  This is reliable because
   * the heading is rendered as "Artist – Title" and both values come from the
   * same raw data.
   */
  function findSongForCard(card, pool) {
    /* Use data-fav-key if already set (happens on re-render) */
    if (card.dataset.favKey) {
      return pool.find(s => songKey(s) === card.dataset.favKey) || null;
    }
    const heading = card.querySelector('.card-heading');
    if (!heading) return null;
    /* Strip icons from the heading text */
    const text = heading.textContent.trim();
    return pool.find(s => {
      const expected = `${s.artist} – ${s.title}`;
      return text.includes(expected);
    }) || null;
  }

  observeGrid(resultsGrid, card => findSongForCard(card, allSongs));
  observeGrid(recentGrid, card => findSongForCard(card, recentSongs));

  /* ── Inline favourites view (renders into the main resultsGrid) ── */

  const favouritesBtn = document.getElementById('favouritesBtn');

  /** True while the results area is displaying the favourites view. */
  let isFavView = false;

  /**
   * Renders all favourited songs into the main resultsGrid, reusing the
   * existing resultsWrapper / showState / setStatus infrastructure.
   */
  function showFavouritesInline() {
    isFavView = true;
    const favs = loadFavs();

    /* Collapse the Recently Released section for focus, same as a search */
    collapseRecentSection();

    if (favs.length === 0) {
      showState('empty');
      /* Swap the empty-state copy to be favourites-specific */
      document.querySelector('#emptyState h4').textContent = 'No favourites yet';
      document.querySelector('#emptyState .text-muted').textContent =
        'Tap the \u2665 icon on any song card to save it here.';
      document.querySelector('#emptyState .empty-icon').className =
        'bi bi-heart empty-icon';
      /* Status bar with proper heart icon via innerHTML */
      setStatus('\u2665 Your Favourites');
      statusText.innerHTML = '<i class="bi bi-heart-fill me-1" style="color:#ef4444;font-size:.9em"></i> Your Favourites';
      emptyState.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }

    /* Reset grid */
    resultsGrid.innerHTML = '';

    const audioNodes = [];

    favs.forEach((song, idx) => {

      /* ── Art ── */
      const isImageUrl = src =>
        src && src.trim() !== '' &&
        !(src.includes('/video/upload/') && !src.match(/\.(jpg|jpeg|png|webp|gif)$/i));

      const artHTML = isImageUrl(song.songArt)
        ? `<img
             src="${escAttr(song.songArt)}"
             alt="${escAttr(song.title)} cover art"
             class="card-art"
             loading="lazy"
             onerror="this.outerHTML='<div class=card-art-fallback><img src=\\'${BRAND_LOGO_ICON}\\' alt=\\'SJr Music\\' class=\\'card-art-fallback-logo\\' /></div>'"
           />`
        : BRAND_ART_FALLBACK_HTML;

      /* ── Featuring chips ── */
      const featuringChips = (song.featuring || '')
        .split(/,|&|\bfeat\.?\b|\bft\.?\b/i)
        .map(n => n.trim())
        .filter(Boolean)
        .map(name =>
          `<button class="tag-chip tag-chip--artist" data-field="artist" data-value="${escAttr(name)}" title="Filter by ${escAttr(name)}">${escHtml(name)}</button>`
        ).join('');

      const chip = (field, value, extraCls = '') => {
        if (!value || !value.trim()) return escHtml(value);
        return `<button class="tag-chip ${extraCls}" data-field="${field}" data-value="${escAttr(value)}" title="Filter by ${escAttr(value)}">${escHtml(value)}</button>`;
      };

      const playCountVal = (song.playCount != null && song.playCount !== '') ? Number(song.playCount) : 0;
      const playCountRow = `
        <li class="detail-row">
          <span class="detail-label">Plays</span>
          <span class="detail-value detail-play-count"><i class="bi bi-play-circle-fill me-1"></i>${playCountVal.toLocaleString()}</span>
        </li>`;

      const rows = [
        { label: 'Artist', valueHtml: `<span class="detail-value detail-artist">${escHtml(song.artist)}</span>`, raw: song.artist },
        { label: 'Featuring', valueHtml: featuringChips ? `<span class="detail-value tag-chips-wrap">${featuringChips}</span>` : '', raw: song.featuring || '' },
        { label: 'Category', valueHtml: `<span class="detail-value detail-category">${chip('category', song.category || '', 'tag-chip--category')}</span>`, raw: song.category || '' },
        { label: 'Genre', valueHtml: `<span class="detail-value">${chip('genre', song.genre || '', 'tag-chip--genre')}</span>`, raw: song.genre || '' },
        { label: 'Album', valueHtml: `<span class="detail-value">${chip('album', song.album || '', 'tag-chip--album')}</span>`, raw: song.album || '' },
        { label: 'Released', valueHtml: `<span class="detail-value">${chip('released', song.released || '', 'tag-chip--released')}</span>`, raw: song.released || '' },
      ]
        .filter(r => r.raw.trim() !== '')
        .map(r => `
        <li class="detail-row">
          <span class="detail-label">${r.label}</span>
          ${r.valueHtml}
        </li>`).join('') + playCountRow;

      /* ── Audio preview ── */
      const hasAudio = isValidAudioUrl(song.songUrl);
      const audioHTML = hasAudio
        ? `<audio class="card-audio" controls preload="none" data-card-index="fav-${idx}">
             <source src="${escAttr(song.songUrl)}" type="audio/mpeg" />
           </audio>`
        : `<p class="no-preview"><i class="bi bi-slash-circle me-1"></i>Preview unavailable</p>`;

      /* ── Download button ── */
      const dlFilename = song.title + ' - ' + song.artist +
        (song.featuring && song.featuring.trim() ? ' ft. ' + song.featuring : '') + '.mp3';
      const downloadHTML = hasAudio
        ? `<button
             class="btn-download"
             data-url="${escAttr(song.songUrl)}"
             data-filename="${escAttr(dlFilename)}">
             <i class="bi bi-download me-2"></i>Download ${escHtml(song.artist)} – ${escHtml(song.title)}
           </button>`
        : '';

      const playOverlayHTML = hasAudio
        ? `<button type="button" class="card-art-play-btn" aria-label="Play ${escAttr(song.title)}" title="Play / Pause"><i class="bi bi-play-fill"></i></button>`
        : '';

      const cardEl = document.createElement('div');
      cardEl.className = 'song-card';
      cardEl.style.animationDelay = `${Math.min(idx * 0.05, 0.5)}s`;
      cardEl.dataset.cardIndex = `fav-${idx}`;
      cardEl.dataset.favKey = songKey(song);
      cardEl.innerHTML = `
        <div class="card-num" data-num="${idx + 1}">${idx + 1}</div>
        <div class="card-art-wrap">
          ${artHTML}
          ${playOverlayHTML}
        </div>
        <div class="card-body">
          <h2 class="card-heading">
            <i class="bi bi-music-note-beamed me-1 card-heading-icon"></i>${escHtml(song.artist)} – ${escHtml(song.title)}
          </h2>
          <ul class="detail-list">
            ${rows}
          </ul>
          <div class="card-player">
            ${audioHTML}
          </div>
          ${downloadHTML}
        </div>`;

      resultsGrid.appendChild(cardEl);

      const audioEl = cardEl.querySelector('audio.card-audio');
      audioNodes.push(audioEl);
    });

    wireAudioAutoplay(audioNodes, favs);
    showState('results');

    /* setStatus uses textContent so we set the count normally then
       override statusText with innerHTML to render the heart icon */
    setStatus('\u2665 Your Favourites', favs.length);
    statusText.innerHTML = '<i class="bi bi-heart-fill me-1" style="color:#ef4444;font-size:.9em"></i> Your Favourites';

    /* Scroll smoothly to the results so they are in view, not hidden
       below the (collapsed) Recently Released section */
    resultsWrapper.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* ── Button click: toggle fav view on/off ── */
  favouritesBtn.addEventListener('click', () => {
    if (isFavView) {
      /* Second click exits the favourites view — same as Clear */
      isFavView = false;
      clearSearch();
    } else {
      showFavouritesInline();
    }
  });

  /* ── When a heart is toggled while in fav view, live-refresh the grid ── */
  /*
   * We patch into the heart-toggle handler by listening for the custom
   * "favchange" event that we dispatch after every toggle (see updated
   * injectHeart below).  This keeps the inline view in sync without
   * modifying any existing code paths.
   */
  document.addEventListener('favchange', () => {
    refreshCountBadge();
    if (isFavView) showFavouritesInline();
  });

  /* ── Exit fav view whenever a real search, clear, or shuffle fires ── */
  searchBtn.addEventListener('click', () => { isFavView = false; }, true);
  clearBtn.addEventListener('click', () => { isFavView = false; }, true);
  retryBtn.addEventListener('click', () => { isFavView = false; }, true);

  /* Shuffle buttons — must reset isFavView so a heart-toggle during shuffled
     playback does NOT reload the favourites view over the shuffled songs. */
  document.getElementById('shuffleBtn').addEventListener('click',
    () => { isFavView = false; }, true);
  /* Also covers the per-category dropdown items */
  document.getElementById('shuffleDropdown')
    .querySelectorAll('.shuffle-dropdown-item')
    .forEach(item => item.addEventListener('click', () => { isFavView = false; }, true));

  /* ── Initialise badge on page load ─────────── */
  refreshCountBadge();

})();


/* =====================================================
   SHUFFLE MODULE  (v2 — split-button with category filter)
   Self-contained IIFE. Reads allSongs (never mutates it).

   API category values (confirmed from live API inspection):
     Nigerian Music → song.category === 'Nigeria Music'
     Foreign Music  → song.category === 'Foreign Music'

   Algorithm: Partial Fisher-Yates — O(SHUFFLE_COUNT) regardless
   of catalogue size.  No duplicates within one shuffle session.
   ===================================================== */

(function initShuffle() {

  const SHUFFLE_COUNT = 50; /* max songs per shuffle */

  /* ── DOM refs ──────────────────────────────── */
  const shuffleBtn = document.getElementById('shuffleBtn');
  const dropdownToggle = document.getElementById('shuffleDropdownToggle');
  const dropdownEl = document.getElementById('shuffleDropdown');
  const shuffleSplitWrap = document.getElementById('shuffleSplitWrap');
  const dropdownItems = dropdownEl.querySelectorAll('.shuffle-dropdown-item');
  const chevronIcon = dropdownToggle.querySelector('.shuffle-chevron-icon');

  /* ── State ─────────────────────────────────── */
  /* Active mode: 'all' | 'nigerian' | 'foreign' | 'gospel' */
  let activeMode = 'all';
  let dropdownOpen = false;

  /* ── Fisher-Yates partial shuffle ──────────── */
  /**
   * Returns `count` unique, randomly-ordered items from `pool`.
   * Never mutates the source array.
   * @param {object[]} pool   Source array
   * @param {number}   count  Items to pick
   * @returns {object[]}
   */
  function pickRandom(pool, count) {
    const copy = pool.slice();          /* shallow copy — never touch allSongs */
    const n = copy.length;
    const take = Math.min(count, n);    /* graceful: return all if fewer than count */

    for (let i = 0; i < take; i++) {
      const j = i + Math.floor(Math.random() * (n - i));
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }

    return copy.slice(0, take);
  }

  /* ── Category pool builder ──────────────────── */
  /**
   * Returns the correct subset of allSongs for the given mode.
   * Uses the exact `category` field values from the live API.
   *
   * Confirmed values (2026-08-09 inspection):
   *   Nigerian → 'Nigeria Music'   (363 songs)
   *   Foreign  → 'Foreign Music'   (119 songs)
   *
   * @param {'all'|'nigerian'|'foreign'} mode
   * @returns {object[]}
   */
  function getPool(mode) {
    if (mode === 'nigerian') {
      return allSongs.filter(s =>
        s.category && s.category.trim() === 'Nigeria Music'
      );
    }
    if (mode === 'foreign') {
      return allSongs.filter(s =>
        s.category && s.category.trim() === 'Foreign Music'
      );
    }
    if (mode === 'gospel') {
      return allSongs.filter(s =>
        s.category && s.category.trim() === 'Gospel Music'
      );
    }
    /* 'all' → entire catalogue */
    return allSongs;
  }

  /* ── Status message builder ─────────────────── */
  function buildStatusHtml(mode, count) {
    if (mode === 'nigerian') {
      return `<i class="bi bi-shuffle me-1" style="color:#f59e0b;font-size:.9em"></i> ` +
        `🇳🇬 Nigerian Shuffle — <strong>${count}</strong> random Nigerian song${count !== 1 ? 's' : ''} selected.`;
    }
    if (mode === 'foreign') {
      return `<i class="bi bi-shuffle me-1" style="color:#818cf8;font-size:.9em"></i> ` +
        `🌎 International Shuffle — <strong>${count}</strong> random foreign song${count !== 1 ? 's' : ''} selected.`;
    }
    if (mode === 'gospel') {
      return `<i class="bi bi-shuffle me-1" style="color:#f97316;font-size:.9em"></i> ` +
        `🙏 Gospel Shuffle — <strong>${count}</strong> random gospel song${count !== 1 ? 's' : ''} selected.`;
    }
    /* 'all' */
    return `<i class="bi bi-shuffle me-1" style="color:#2dd4bf;font-size:.9em"></i> ` +
      `🔀 Shuffle Mix — <strong>${count}</strong> random song${count !== 1 ? 's' : ''} from your catalogue.`;
  }

  /* ── Core execute-shuffle ───────────────────── */
  function executeShuffle(mode) {
    /* Guard: catalogue must be loaded */
    if (!allSongs || allSongs.length === 0) {
      setStatus('Catalogue is still loading — please wait a moment and try again.');
      return;
    }

    /* Animate the shuffle icon */
    shuffleBtn.classList.add('shuffling');
    shuffleBtn.addEventListener('animationend', () => {
      shuffleBtn.classList.remove('shuffling');
    }, { once: true });

    const pool = getPool(mode);
    const picked = pickRandom(pool, SHUFFLE_COUNT);

    if (picked.length === 0) {
      setStatus(`No songs found for the selected category. Try a different shuffle option.`);
      return;
    }

    /* Collapse recently-released section for focus */
    collapseRecentSection();

    /* Render using existing infrastructure — hearts / download / audio all wire up */
    renderResults(picked, {});

    /* Override the generic status text with our shuffle-specific message */
    statusText.innerHTML = buildStatusHtml(mode, picked.length);

    /* Scroll results into view */
    resultsWrapper.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* ── Active-mode indicator ──────────────────── */
  function setActiveMode(mode) {
    activeMode = mode;

    dropdownItems.forEach(item => {
      const isActive = item.dataset.shuffleMode === mode;
      item.classList.toggle('shuffle-item-active', isActive);
      item.setAttribute('aria-checked', isActive ? 'true' : 'false');
    });
  }

  /* ── Dropdown open / close ──────────────────── */
  function openDropdown() {
    dropdownOpen = true;
    dropdownEl.classList.add('shuffle-dropdown-open');
    dropdownToggle.setAttribute('aria-expanded', 'true');
    chevronIcon.style.transform = 'rotate(180deg)';

    /* Focus first item for keyboard navigation */
    const first = dropdownEl.querySelector('.shuffle-dropdown-item');
    if (first) first.focus();
  }

  function closeDropdown() {
    dropdownOpen = false;
    dropdownEl.classList.remove('shuffle-dropdown-open');
    dropdownToggle.setAttribute('aria-expanded', 'false');
    chevronIcon.style.transform = '';
  }

  function toggleDropdown() {
    if (dropdownOpen) {
      closeDropdown();
    } else {
      openDropdown();
    }
  }

  /* ── Event: main shuffle button ─────────────── */
  shuffleBtn.addEventListener('click', () => {
    closeDropdown();
    executeShuffle(activeMode);   /* uses current (or default 'all') mode */
  });

  /* ── Event: dropdown toggle (▼) ─────────────── */
  dropdownToggle.addEventListener('click', e => {
    e.stopPropagation();
    toggleDropdown();
  });

  /* ── Event: dropdown items ───────────────────── */
  dropdownItems.forEach(item => {
    item.addEventListener('click', e => {
      e.stopPropagation();
      const mode = item.dataset.shuffleMode;
      setActiveMode(mode);
      closeDropdown();
      executeShuffle(mode);
    });
  });

  /* ── Keyboard: dropdown arrow-key navigation ─── */
  dropdownEl.addEventListener('keydown', e => {
    const items = [...dropdownEl.querySelectorAll('.shuffle-dropdown-item')];
    const cur = document.activeElement;
    const idx = items.indexOf(cur);

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (idx < items.length - 1) items[idx + 1].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (idx > 0) items[idx - 1].focus();
      else { closeDropdown(); dropdownToggle.focus(); }
    } else if (e.key === 'Escape') {
      closeDropdown();
      dropdownToggle.focus();
    } else if (e.key === 'Tab') {
      closeDropdown();
    }
  });

  /* ── Close on outside click ─────────────────── */
  document.addEventListener('click', e => {
    if (dropdownOpen && !shuffleSplitWrap.contains(e.target)) {
      closeDropdown();
    }
  });

  /* ── Close on Escape anywhere ───────────────── */
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && dropdownOpen) {
      closeDropdown();
      dropdownToggle.focus();
    }
  });

  /* ── Close dropdown when user runs a real search or clears ─ */
  document.getElementById('searchBtn').addEventListener('click', closeDropdown, true);
  document.getElementById('clearBtn').addEventListener('click', closeDropdown, true);

  /* ── Initialise active-mode ARIA attributes ─── */
  setActiveMode('all');

})();


/* =====================================================
   PLAY TRACKER MODULE  (v1)

   Tracks actual, seek-proof accumulated listening time for
   each song.  Sends POST /music/:id/play once the user has
   genuinely heard ≥ 60 % of a song's duration.

   Design contract
   ───────────────
   • Zero modifications to any existing function.
   • Hooks in by wrapping wireAudioAutoplay() after it is
     defined — the wrapper is transparent to all callers.
   • Uses performance.now() wall-clock deltas (NOT currentTime
     deltas) so seeking forward NEVER credits skipped time.
   • sessionId  — stable for the full page lifetime.
   • eventId    — fresh UUID per song play session.
   • playCountRegistered set BEFORE the async fetch() call
     to prevent duplicate POSTs from rapid timeupdate ticks.
   • On network error: playback is unaffected; no manual
     increment is done; flag stays true for this session.
   • Backend playCount is authoritative — never increment locally.
   ===================================================== */

(function initPlayTracker() {

  /* ── Session identity ──────────────────────────────────────────────────── */

  /**
   * Stable identifier that groups all play events from this page load.
   * Never reset — survives song changes, pause/resume, and shuffle.
   */
  const sessionId = crypto.randomUUID();

  /* ── Tracker state ─────────────────────────────────────────────────────── */

  /**
   * Single mutable tracker object.  Reset on every new song play session
   * (different song, OR same song restarted from position 0).
   *
   * songId                   – resolved API id of the tracked song
   * songObj                  – live song data object (mutated on playCount update)
   * accumulatedListeningTime – seconds of genuine, seek-proof listening
   * playCountRegistered      – true once POST has been dispatched (deduplication)
   * eventId                  – UUID per play session (backend deduplication)
   * lastTickTime             – performance.now() stamp of the last timeupdate
   *                            tick; null when paused / after seeking / not started
   * playCountEl              – cached .detail-play-count DOM node for this card
   */
  let tracker = {
    songId: null,
    songObj: null,
    accumulatedListeningTime: 0,
    playCountRegistered: false,
    eventId: null,
    lastTickTime: null,
    playCountEl: null,
  };

  /* ── Constants ─────────────────────────────────────────────────────────── */

  /**
   * timeupdate fires ~4 × per second.  A gap > 2 s almost certainly means
   * the tab was backgrounded or JS execution was throttled.  Cap the delta
   * to prevent phantom listening time from inflating accumulatedListeningTime.
   */
  const MAX_TICK_DELTA_S = 2;

  /* ── ID helper ─────────────────────────────────────────────────────────── */

  /**
   * Resolves the song's unique API identifier.
   * Tries song.id first, falls back to song._id (MongoDB convention).
   * Returns null if neither exists.
   *
   * @param {object} song  Raw song object from the API
   * @returns {string|number|null}
   */
  function getSongId(song) {
    if (song == null) return null;
    if (song.id != null) return song.id;
    if (song._id != null) return song._id;
    return null;
  }

  /* ── Grid helper ───────────────────────────────────────────────────────── */

  /**
   * Returns the grid element that owns a card identified by cardIndex.
   * Mirrors the private ownerGrid() inside wireAudioAutoplay.
   *   recent-N  → recentGrid
   *   fav-N     → resultsGrid (favourites view renders into resultsGrid)
   *   N         → resultsGrid
   *
   * @param {string} cardIndex  Value of audio.dataset.cardIndex
   * @returns {HTMLElement}
   */
  function ownerGrid(cardIndex) {
    return String(cardIndex).startsWith('recent-') ? recentGrid : resultsGrid;
  }

  /* ── Tracker reset ─────────────────────────────────────────────────────── */

  /**
   * Resets the tracker for a brand-new song play session.
   * Called when a different song starts, OR when the same song
   * restarts from the beginning (currentTime ≈ 0).
   *
   * @param {object}           song   Song data object from the API
   * @param {HTMLAudioElement} audio  The <audio> element that just started
   */
  function resetTracker(song, audio) {
    tracker.songId = getSongId(song);
    tracker.songObj = song;
    tracker.accumulatedListeningTime = 0;
    tracker.playCountRegistered = false;
    tracker.eventId = crypto.randomUUID();
    tracker.lastTickTime = null; /* initialised on first timeupdate tick */

    /* Cache the play-count DOM element for this card (direct DOM lookup,
       not a live HTMLCollection, so it's safe across re-renders of OTHER cards) */
    const ci = audio.dataset.cardIndex;
    const grid = ownerGrid(ci);
    const card = grid.querySelector(`.song-card[data-card-index="${ci}"]`);
    tracker.playCountEl = card ? card.querySelector('.detail-play-count') : null;

    console.debug(
      `[PlayTracker] ▶ New session — "${song.title}" (id: ${tracker.songId})`,
      `eventId: ${tracker.eventId}`
    );
  }

  /* ── Network: POST /music/:id/play ────────────────────────────────────── */

  /**
   * Posts a qualified play event to the backend.
   * Fully error-isolated — NEVER throws, NEVER stops playback,
   * NEVER manually increments the count.
   *
   * On success: backend returns the authoritative global playCount,
   * which is written into the live song object and every visible DOM element.
   *
   * On failure: a console warning is emitted; no UI change is made.
   *             playCountRegistered stays true so this session does not retry.
   *             (Future extension: queue payload for offline/retry support.)
   *
   * @param {string|number} songId
   * @param {{ eventId: string, sessionId: string,
   *           listenedSeconds: number, duration: number }} payload
   */
  async function registerPlayCount(songId, payload) {
    console.info(
      `[PlayTracker] ↑ POST /music/${songId}/play`,
      `— listened ${payload.listenedSeconds.toFixed(1)} s`,
      `/ ${payload.duration.toFixed(1)} s total`
    );

    try {
      const res = await fetch(`${API_URL}/${songId}/play`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const data = await res.json();

      if (data && data.success === true && data.counted === true) {
        console.info(
          `[PlayTracker] ✓ Counted — songId: ${data.songId},`,
          `global playCount: ${data.playCount}`
        );

        /* Update live song object so future re-renders use the correct value */
        if (
          tracker.songObj &&
          String(getSongId(tracker.songObj)) === String(data.songId)
        ) {
          tracker.songObj.playCount = data.playCount;
        }

        /* Propagate into allSongs + recentSongs in-place */
        updateSongInCatalogues(data.songId, data.playCount);

        /* Refresh every visible play-count element for this song */
        updatePlayCountUI(data.songId, data.playCount);

      } else {
        /* Backend acknowledged but did NOT count (e.g. duplicate eventId) */
        console.info(
          '[PlayTracker] Response received but not counted:',
          JSON.stringify(data)
        );
      }

    } catch (err) {
      /*
       * Network error, non-OK status, or JSON parse failure.
       * Playback must not be affected.  Do NOT flip playCountRegistered
       * back to false — this session will not retry, preventing a flood
       * of duplicate requests if the network is flaky.
       */
      console.warn('[PlayTracker] POST failed — playback unaffected:', err);
    }
  }

  /* ── Catalogue update ──────────────────────────────────────────────────── */

  /**
   * Updates the playCount field on every matching song object in
   * allSongs and recentSongs so any subsequent re-render reflects
   * the backend-authoritative value without a page reload.
   *
   * ALSO patches the localStorage favourites snapshot so that:
   *   • Cards rendered after the play (e.g. opening Favourites view after
   *     listening) show the current count immediately.
   *   • Page refreshes load the correct count from localStorage.
   *
   * @param {string|number} songId
   * @param {number}        playCount
   */
  function updateSongInCatalogues(songId, playCount) {
    const id = String(songId);
    for (const song of allSongs) {
      if (String(getSongId(song)) === id) song.playCount = playCount;
    }
    for (const song of recentSongs) {
      if (String(getSongId(song)) === id) song.playCount = playCount;
    }
    /* Patch localStorage so Favourites view renders fresh counts */
    syncFavouritesStoragePlayCount(id, playCount);
  }

  /**
   * Reads the favourites array from localStorage, updates the playCount on any
   * entry whose id matches, and writes it back.
   * Silently no-ops if localStorage is unavailable or the JSON is corrupt.
   *
   * @param {string} songId    String-coerced song id
   * @param {number} playCount New authoritative count from the backend
   */
  function syncFavouritesStoragePlayCount(songId, playCount) {
    const LS_KEY = 'sjrmusic_favourites';
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) return;
      const favs = JSON.parse(raw);
      if (!Array.isArray(favs)) return;

      let changed = false;
      for (const fav of favs) {
        if (String(getSongId(fav)) === songId) {
          fav.playCount = playCount;
          changed = true;
        }
      }

      if (changed) {
        localStorage.setItem(LS_KEY, JSON.stringify(favs));
        console.debug(
          `[PlayTracker] localStorage favourites updated — songId: ${songId},`,
          `playCount: ${playCount}`
        );
      }
    } catch (err) {
      /* localStorage may be unavailable (private mode quota, etc.) — ignore */
      console.debug('[PlayTracker] Could not update localStorage favourites:', err);
    }
  }

  /* ── DOM update ────────────────────────────────────────────────────────── */

  /**
   * Updates every visible .detail-play-count element for the given song.
   *
   * Two passes:
   *  1. tracker.playCountEl — the cached element for the currently-playing
   *     card (instant, always accurate even before data-song-id is stamped).
   *  2. data-song-id scan across both grids — catches duplicate cards that
   *     may appear simultaneously in the Recent and Search/Shuffle grids.
   *
   * @param {string|number} songId
   * @param {number}        playCount
   */
  function updatePlayCountUI(songId, playCount) {
    const html = `<i class="bi bi-play-circle-fill me-1"></i>${Number(playCount).toLocaleString()}`;
    const id = String(songId);

    /* Pass 1 — cached element for the playing card */
    if (tracker.playCountEl) {
      tracker.playCountEl.innerHTML = html;
    }

    /* Pass 2 — any other visible cards stamped with data-song-id */
    [resultsGrid, recentGrid].forEach(grid => {
      grid
        .querySelectorAll(`.song-card[data-song-id="${CSS.escape(id)}"] .detail-play-count`)
        .forEach(el => { el.innerHTML = html; });
    });
  }

  /* ── Per-node listener attachment ─────────────────────────────────────── */

  /**
   * Attaches four event listeners to each audio node in a batch.
   * Called immediately after wireAudioAutoplay has attached its own
   * listeners — the order doesn't matter because each module only reads
   * from / writes to its own state.
   *
   * @param {(HTMLAudioElement|null)[]} audioNodes  Parallel to songs[]
   * @param {object[]}                  songs       Raw song data objects
   */
  function attachTrackerListeners(audioNodes, songs) {
    audioNodes.forEach((audio, idx) => {
      if (!audio) return;

      const song = songs[idx];
      if (!song) return;

      const songId = getSongId(song);

      /* Stamp data-song-id on the <audio> element so the MutationObserver
         below can propagate it to the parent .song-card */
      if (songId != null) audio.dataset.songId = String(songId);

      /* ── play ──────────────────────────────────────────────────────────
         Fires on EVERY audio.play() call — fresh starts AND resumes.

         Reset the tracker only when:
           (a) a DIFFERENT song is now playing   (tracker.songId changed), OR
           (b) the SAME song is restarting       (currentTime ≈ 0, as set by
               playSongByIndex before calling audio.play())

         This preserves accumulatedListeningTime across pause → resume cycles
         for the same song, while giving each new listening session a clean slate.
      ────────────────────────────────────────────────────────────────── */
      audio.addEventListener('play', () => {
        const resolvedId = getSongId(song);
        const isDifferentSong = String(tracker.songId) !== String(resolvedId);
        /* playSongByIndex() sets currentTime = 0 synchronously before play(),
           so currentTime < 1 reliably identifies a deliberate restart.      */
        const isFreshStart = audio.currentTime < 1;

        if (isDifferentSong || isFreshStart) {
          resetTracker(song, audio);
        }
        /*
         * Resume path (same song, currentTime > 1):
         *   tracker state is fully preserved.
         *   lastTickTime remains null — the NEXT timeupdate tick will
         *   initialise it without crediting the pause gap as listening time.
         */
      });

      /* ── pause ─────────────────────────────────────────────────────────
         Stop the accumulation clock.  Zeroing lastTickTime means the gap
         between pause and the next resume is never credited.
      ────────────────────────────────────────────────────────────────── */
      audio.addEventListener('pause', () => {
        if (String(tracker.songId) !== String(getSongId(song))) return;
        tracker.lastTickTime = null;
      });

      /* ── seeked ────────────────────────────────────────────────────────
         User finished a seek (fired after currentTime has jumped).
         Zero lastTickTime so:
           • the duration of the drag is not credited, AND
           • any latent gap between the old position and the new one
             (which could be huge on a forward seek) is not credited.
         The NEXT timeupdate tick will safely re-initialise the clock
         from the new playback position.
      ────────────────────────────────────────────────────────────────── */
      audio.addEventListener('seeked', () => {
        if (String(tracker.songId) !== String(getSongId(song))) return;
        tracker.lastTickTime = null;
        console.debug(
          `[PlayTracker] ⇢ Seeked — accumulated so far:`,
          `${tracker.accumulatedListeningTime.toFixed(2)} s`
        );
      });

      /* ── timeupdate ────────────────────────────────────────────────────
         The accumulation heartbeat.  Fires ~4 × per second during playback.

         Algorithm:
           1. Guard: skip if this is not the currently tracked song.
           2. Guard: skip if the audio is paused (can fire briefly after seek
              while still paused in some browsers).
           3. If lastTickTime is null (first tick after play/resume/seeked),
              initialise it without crediting any delta — this absorbs the
              unknown pause gap cleanly.
           4. Compute wall-clock delta via performance.now().
              Cap at MAX_TICK_DELTA_S (2 s) to guard against backgrounded tabs
              or browser JS throttling inflating the count.
           5. Add delta to accumulatedListeningTime.
           6. Check the 60 % threshold.  If met and not yet registered:
                a. Set playCountRegistered = true BEFORE the async fetch().
                   This prevents a second tick (< 1 ms later) from also
                   passing the threshold and firing a duplicate request.
                b. Call registerPlayCount() with the full payload.
      ────────────────────────────────────────────────────────────────── */
      audio.addEventListener('timeupdate', () => {
        /* Guard 1 — only track the active song */
        if (String(tracker.songId) !== String(getSongId(song))) return;
        /* Guard 2 — don't accumulate while paused */
        if (audio.paused) return;

        const now = performance.now();

        if (tracker.lastTickTime === null) {
          /* First tick: initialise clock, credit nothing */
          tracker.lastTickTime = now;
          return;
        }

        /* Wall-clock delta in seconds, capped */
        const delta = Math.min(
          (now - tracker.lastTickTime) / 1000,
          MAX_TICK_DELTA_S
        );
        tracker.lastTickTime = now;

        if (delta > 0) {
          tracker.accumulatedListeningTime += delta;
        }

        /* ── 60 % threshold check ──────────────────────────────────── */
        if (
          !tracker.playCountRegistered &&
          isFinite(audio.duration) &&
          audio.duration > 0 &&
          tracker.accumulatedListeningTime >= audio.duration * 0.60
        ) {
          /* Lock BEFORE async call — prevents race with next tick */
          tracker.playCountRegistered = true;

          registerPlayCount(getSongId(song), {
            eventId: tracker.eventId,
            sessionId: sessionId,
            listenedSeconds: parseFloat(tracker.accumulatedListeningTime.toFixed(3)),
            duration: parseFloat(audio.duration.toFixed(3)),
          });
        }
      });

    }); /* end audioNodes.forEach */
  }

  /* ── data-song-id stamping via MutationObserver ───────────────────────── */

  /*
   * Two responsibilities:
   *
   *  1. STAMP data-song-id on every newly-added .song-card so that
   *     updatePlayCountUI() can find duplicate cards across both grids.
   *
   *  2. AUTO-CORRECT the displayed play count using the live allSongs data.
   *     This covers the critical case where Favourites (or any other view) is
   *     opened AFTER a play has already been registered — the card is rendered
   *     from a localStorage snapshot that may be stale, but the MutationObserver
   *     fires after wireAudioAutoplay runs (microtask queue), so allSongs already
   *     holds the authoritative count.  The correction is instant and invisible.
   *
   *     This also fixes the post-refresh staleness: after fetchCatalogue() loads
   *     fresh data from the API into allSongs, any Favourites card rendered will
   *     be corrected to the API's current playCount on the spot.
   */
  function observeGridForSongId(grid, getPool) {
    const observer = new MutationObserver(mutations => {
      mutations.forEach(mut => {
        mut.addedNodes.forEach(node => {
          if (node.nodeType !== 1) return; /* element nodes only */

          const cards = node.classList?.contains('song-card')
            ? [node]
            : [...node.querySelectorAll('.song-card')];

          cards.forEach(card => {
            /* ── Step 1: Resolve and stamp data-song-id ── */
            let resolvedId = card.dataset.songId || null;

            if (!resolvedId) {
              /* Fast path: <audio> already has data-song-id from attachTrackerListeners */
              const audioEl = card.querySelector('audio.card-audio');
              if (audioEl?.dataset.songId) {
                resolvedId = audioEl.dataset.songId;
                card.dataset.songId = resolvedId;
              }
            }

            if (!resolvedId) {
              /* Fallback: match by "Artist – Title" heading text against the pool */
              const heading = card.querySelector('.card-heading');
              if (!heading) return;
              const headingText = heading.textContent.trim();
              const pool = getPool();
              const match = pool.find(
                s => headingText.includes(`${s.artist} – ${s.title}`)
              );
              if (match) {
                const id = getSongId(match);
                if (id != null) {
                  resolvedId = String(id);
                  card.dataset.songId = resolvedId;
                }
              }
            }

            if (!resolvedId) return; /* could not identify song — skip */

            /* ── Step 2: Auto-correct displayed play count ── */
            /*
             * Look up the song in allSongs (fresh from API / updated by tracker).
             * If its playCount differs from what's currently rendered, correct it.
             * This silently fixes:
             *   • Favourites cards opened after a play was already registered.
             *   • Post-refresh Favourites rendering (allSongs has latest API data).
             *   • Any other card rendered from a stale snapshot.
             */
            const livePool = getPool();
            const liveSong = livePool.find(s => String(getSongId(s)) === resolvedId)
              /* also check allSongs as a global fallback */
              || allSongs.find(s => String(getSongId(s)) === resolvedId);

            if (liveSong && liveSong.playCount != null) {
              const pcEl = card.querySelector('.detail-play-count');
              if (pcEl) {
                const corrected =
                  `<i class="bi bi-play-circle-fill me-1"></i>` +
                  `${Number(liveSong.playCount).toLocaleString()}`;
                /* Only rewrite if the count has changed — avoids unnecessary DOM churn */
                const currentText = pcEl.textContent.trim();
                if (currentText !== String(Number(liveSong.playCount).toLocaleString())) {
                  pcEl.innerHTML = corrected;
                }
              }
            }
          });
        });
      });
    });
    observer.observe(grid, { childList: true });
  }

  observeGridForSongId(resultsGrid, () => allSongs);
  observeGridForSongId(recentGrid, () => recentSongs);

  /* ── wireAudioAutoplay wrapper ─────────────────────────────────────────── */

  /*
   * The least-invasive possible integration point.
   *
   * wireAudioAutoplay() is called in four places:
   *   • buildRecentGrid()      — recent section on page load / filter
   *   • renderResults()        — search / shuffle / favourites
   *   (wireAudioAutoplay itself is a function declaration, so the name binding
   *   is writable — standard JS, no monkey-patching weirdness involved.)
   *
   * We save a reference to the original, then replace the binding with a thin
   * wrapper that calls the original first, then calls attachTrackerListeners
   * with the same arguments.  All existing behaviour is preserved exactly.
   *
   * Because this IIFE runs synchronously at parse time — before any
   * DOMContentLoaded handler fires — the wrapper is in place before
   * wireAudioAutoplay() is ever called.
   */
  const _originalWireAudioAutoplay = wireAudioAutoplay; /* eslint-disable-line no-use-before-define */

  wireAudioAutoplay = function trackedWireAudioAutoplay(audioNodes, songs = []) { /* eslint-disable-line no-func-assign */
    /* Run all existing wiring (crossfade, preload, single-playback, media session) */
    _originalWireAudioAutoplay(audioNodes, songs);
    /* Attach play-count tracker listeners to the same batch of nodes */
    attachTrackerListeners(audioNodes, songs);
  };

  /* ── Init log ──────────────────────────────────────────────────────────── */
  console.info('[PlayTracker] Initialised — sessionId:', sessionId);

})(); /* end initPlayTracker */


/* =====================================================
   SERVICE WORKER REGISTRATION  (PWA)

   Registers sw.js from the app's own origin.
   Handles the "new version available" update flow
   by showing a polished toast notification.

   Design:
   • Progressive enhancement — no-ops silently on
     browsers that don't support service workers.
   • Shows a toast so the user can CHOOSE when to
     reload (prevents mid-session disruption).
   • Does NOT auto-reload on controllerchange — that
     would interrupt a playing song.
   • Checks for updates on startup + every 30 minutes
     so long-lived tabs always detect new deploys.
   ===================================================== */

(function initServiceWorker() {

  if (!('serviceWorker' in navigator)) {
    console.info('[SW] Service Workers not supported in this browser.');
    return;
  }

  let updateToast = null;
  let pendingRegistration = null;
  let toastShown = false;

  /* ── Build update toast ──────────────────────────── */
  function buildUpdateToast(buildVersion) {
    if (updateToast) return updateToast;

    updateToast = document.createElement('div');
    updateToast.className = 'pwa-update-toast';
    updateToast.setAttribute('role', 'alert');
    updateToast.setAttribute('aria-live', 'polite');
    updateToast.innerHTML = `
      <img src="${BRAND_LOGO_ICON}" alt="" class="pwa-update-toast-logo" />
      <div class="pwa-update-toast-text">
        <strong>SJr Music updated!</strong><br>
        A new version is ready — refresh to get the latest.
      </div>
      <button class="btn-pwa-update" id="pwaUpdateBtn">Refresh</button>`;

    document.body.appendChild(updateToast);

    document.getElementById('pwaUpdateBtn').addEventListener('click', () => {
      /* Tell the waiting SW to skip waiting, then reload */
      if (pendingRegistration && pendingRegistration.waiting) {
        pendingRegistration.waiting.postMessage({ type: 'SKIP_WAITING' });
      }
      window.location.reload();
    });

    return updateToast;
  }

  function showUpdateToast(registration, buildVersion) {
    if (toastShown) return; /* only show once per page load */
    toastShown = true;
    pendingRegistration = registration;
    const toast = buildUpdateToast(buildVersion);
    setTimeout(() => toast.classList.add('pwa-toast-visible'), 800);
    console.info('[SW] Update available — showing reload toast.');
  }

  /* ── Track a newly installing SW ────────────────── */
  function trackInstalling(registration) {
    const installing = registration.installing;
    if (!installing) return;

    installing.addEventListener('statechange', () => {
      /* 'installed' + existing controller = update ready for user */
      if (installing.state === 'installed' && navigator.serviceWorker.controller) {
        showUpdateToast(registration);
      }
    });
  }

  /* ── Register sw.js ─────────────────────────────── */
  navigator.serviceWorker.register('/sw.js', { scope: '/' })
    .then(registration => {
      console.info('[SW] Registered — scope:', registration.scope);
      console.log('SJrMusic Service Worker:', registration);

      /* An SW is already waiting (e.g., user had tab open across deploy) */
      if (registration.waiting && navigator.serviceWorker.controller) {
        showUpdateToast(registration);
      }

      trackInstalling(registration);

      /* New SW found (update discovered) */
      registration.addEventListener('updatefound', () => {
        trackInstalling(registration);
      });

      /* ── Periodic update check ────────────────────────
         Force the browser to check sw.js for changes:
           • Once immediately after registration
           • Every 30 minutes while the tab stays open

         Without this, the browser only re-fetches sw.js
         on navigation. Long-lived tabs never detect new
         deploys. registration.update() triggers a fresh
         byte-comparison against the server's sw.js.     */
      registration.update().catch(() => { /* non-fatal */ });

      const SW_UPDATE_INTERVAL_MS = 30 * 60 * 1000; /* 30 minutes */
      setInterval(() => {
        registration.update().catch(() => { /* non-fatal */ });
      }, SW_UPDATE_INTERVAL_MS);

      /* ── controllerchange ────────────────────────────
         Fired when a new SW takes control (after
         skipWaiting + clients.claim()).

         IMPORTANT: We do NOT auto-reload here.
         Auto-reloading on controllerchange would
         interrupt a currently playing song without
         user consent. The toast "Refresh" button
         handles the user-initiated reload instead.

         We simply log the event for debugging.        */
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        console.info('[SW] Controller changed — new SW is now active.');
        /* Do NOT call window.location.reload() here. */
      });
    })
    .catch(err => {
      console.warn('[SW] Registration failed:', err);
    });

  /* ── Incoming messages from the SW ──────────────── */
  navigator.serviceWorker.addEventListener('message', (event) => {
    if (!event.data) return;

    switch (event.data.type) {
      case 'SW_VERSION':
        console.info('[SW] Version info:', event.data);
        break;

      case 'SW_ACTIVATED':
        /* New SW activated and claimed clients.
           Show the toast so the user can refresh
           and get the latest files.              */
        console.info('[SW] New SW activated:', event.data);
        /* The SW has already claimed control — pages are
           now being served by the new SW. Prompt user. */
        navigator.serviceWorker.getRegistration('/').then(reg => {
          if (reg) showUpdateToast(reg, event.data.buildVersion);
        }).catch(() => { /* non-fatal */ });
        break;

      default:
      /* Unknown message — ignore */
    }
  });

})();


/* =====================================================
   PWA INSTALL PROMPT  (PWA)

   Listens for beforeinstallprompt (Chromium) and shows
   a polished install banner.  No-ops gracefully on
   browsers that don't support the prompt.
   ===================================================== */

(function initPWAInstall() {

  const LS_DISMISSED_KEY = 'sjrmusic_install_dismissed';

  let deferredPrompt = null;
  const banner = document.getElementById('pwaInstallBanner');
  const installBtn = document.getElementById('pwaInstallBtn');
  const dismissBtn = document.getElementById('pwaInstallDismiss');

  if (!banner || !installBtn || !dismissBtn) return;

  function showBanner() {
    banner.classList.add('pwa-banner-visible');
    banner.removeAttribute('aria-hidden');
    console.info('[PWA Install] Banner shown.');
  }

  function hideBanner() {
    banner.classList.remove('pwa-banner-visible');
    banner.setAttribute('aria-hidden', 'true');
  }

  function isStandalone() {
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true
    );
  }

  if (isStandalone() || localStorage.getItem(LS_DISMISSED_KEY) === 'true') {
    return;
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    setTimeout(showBanner, 2000);
  });

  installBtn.addEventListener('click', async () => {
    if (!deferredPrompt) return;
    hideBanner();
    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    console.info('[PWA Install] User choice:', outcome);
    deferredPrompt = null;
  });

  dismissBtn.addEventListener('click', () => {
    hideBanner();
    deferredPrompt = null;
    try { localStorage.setItem(LS_DISMISSED_KEY, 'true'); } catch { /* quota */ }
    console.info('[PWA Install] Banner dismissed by user.');
  });

  window.addEventListener('appinstalled', () => {
    hideBanner();
    deferredPrompt = null;
    try { localStorage.removeItem(LS_DISMISSED_KEY); } catch { /* quota */ }
    console.info('[PWA Install] App installed successfully.');
  });

})();


/* =====================================================
   MEDIA SESSION — SEEK EXTENSIONS

   seekbackward / seekforward are now registered inside
   initMediaSession() with iOS detection logic.

   iOS Safari:  handlers are set to null so the lock
                screen shows Prev/Next instead of seek.
   Android / Desktop Chrome:  real seek handlers with
                a 10-second step are registered.

   This block is intentionally left empty — the logic
   has been consolidated into initMediaSession() above
   to guarantee atomic handler registration before the
   first play event.
   ===================================================== */


/* =====================================================
   OFFLINE PLAY-COUNT SYNC  (PWA)

   When POST /music/:id/play fails due to a network
   error, the play event is queued in IndexedDB.
   When connectivity returns, all queued events are
   retried.  eventId idempotency on the backend
   prevents double-counting.

   Two parts:
   1. window.fetch patch — intercepts POST /play failures
      and queues them via SJrIDB.addPendingPlay().
   2. Sync runner — on window 'online' and on page load,
      drains the queue by POSTing to the backend.
   ==================================================== */

(function initOfflinePlaySync() {

  /* ── Sync runner ─────────────────────────────── */

  async function syncPendingPlays() {
    if (typeof SJrIDB === 'undefined') return;
    if (!navigator.onLine) return;

    let pending;
    try {
      await SJrIDB.open();
      pending = await SJrIDB.getPendingPlays();
    } catch (err) {
      console.warn('[OfflineSync] Could not read pending plays:', err);
      return;
    }

    if (pending.length === 0) return;
    console.info(`[OfflineSync] Syncing ${pending.length} pending play event(s)…`);

    for (const event of pending) {
      const { songId, eventId, sessionId, listenedSeconds, duration } = event;
      if (!songId || !eventId) {
        await SJrIDB.removePendingPlay(eventId).catch(() => { });
        continue;
      }

      try {
        const res = await fetch(`${API_URL}/${songId}/play`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ eventId, sessionId, listenedSeconds, duration }),
        });

        if (res.ok) {
          const data = await res.json();
          if (data && data.success) {
            console.info(
              `[OfflineSync] ✓ Synced eventId: ${eventId}`,
              data.counted ? `→ counted (playCount: ${data.playCount})` : '→ already counted (idempotent)'
            );
            /* Update live catalogue if backend confirmed a new count */
            if (data.counted && data.playCount != null) {
              const sid = String(data.songId);
              for (const s of allSongs) {
                if (String(s.id || s._id) === sid) s.playCount = data.playCount;
              }
            }
          }
          await SJrIDB.removePendingPlay(eventId);
        } else {
          console.warn(`[OfflineSync] Server ${res.status} for eventId ${eventId} — will retry.`);
        }
      } catch (fetchErr) {
        console.warn('[OfflineSync] Network error — stopping sync. Events remain queued.', fetchErr.message);
        break;
      }
    }
  }

  /* ── Queue helper (exposed globally for fetch patch) ── */

  window.sjrQueueOfflinePlay = async function (songId, payload) {
    if (typeof SJrIDB === 'undefined') {
      console.warn('[OfflineSync] SJrIDB unavailable — play event lost.');
      return;
    }
    try {
      await SJrIDB.open();
      await SJrIDB.addPendingPlay({
        songId: String(songId),
        eventId: payload.eventId,
        sessionId: payload.sessionId,
        listenedSeconds: payload.listenedSeconds,
        duration: payload.duration,
        createdAt: new Date().toISOString(),
      });
      const count = await SJrIDB.getPendingPlayCount();
      console.info(`[OfflineSync] Play queued — total pending: ${count}`);
    } catch (err) {
      console.warn('[OfflineSync] Failed to queue play event:', err);
    }
  };

  /* ── Trigger sync on reconnect ─────────────────── */
  window.addEventListener('online', () => {
    console.info('[OfflineSync] Connection restored — syncing…');
    setTimeout(syncPendingPlays, 1500);
  });

  /* ── Sync on page load (picks up previous offline sessions) ── */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      if (navigator.onLine) setTimeout(syncPendingPlays, 3000);
    });
  } else {
    if (navigator.onLine) setTimeout(syncPendingPlays, 3000);
  }

  console.info('[OfflineSync] Initialised.');

})();


/* =====================================================
   FETCH PATCH — OFFLINE PLAY-COUNT QUEUING  (PWA)

   Targeted, minimal patch: intercepts only POST requests
   to /music/:id/play that fail with a network error.
   All other fetch() calls are completely untouched.

   When the fetch throws (offline / network failure):
   → The play event payload is stored in IndexedDB
     via window.sjrQueueOfflinePlay().
   → The error is re-thrown so initPlayTracker's catch
     block still runs (it logs the warning and keeps
     playCountRegistered=true to prevent tracker retries).

   SECURITY: The payload contains only:
     eventId, sessionId, listenedSeconds, duration
   No credentials are stored.
   ===================================================== */

(function patchFetchForOfflinePlayCount() {

  const PLAY_ENDPOINT_RE = /\/music\/[^/]+\/play$/i;
  const _originalFetch = window.fetch;

  window.fetch = async function pwaFetch(input, init) {
    const url = typeof input === 'string' ? input : (input.url || '');
    const method = (init && init.method ? init.method : (input.method || 'GET')).toUpperCase();

    /* Only intercept POST to play endpoint */
    if (method === 'POST' && PLAY_ENDPOINT_RE.test(url)) {
      try {
        return await _originalFetch(input, init);
      } catch (networkErr) {
        console.warn('[OfflineSync] POST /play network error — queueing:', networkErr.message);

        if (init && init.body && typeof window.sjrQueueOfflinePlay === 'function') {
          try {
            const payload = JSON.parse(init.body);
            const match = url.match(/\/music\/([^/]+)\/play/i);
            const songId = match ? match[1] : null;
            if (songId && payload.eventId) {
              await window.sjrQueueOfflinePlay(songId, payload);
            }
          } catch (parseErr) {
            console.warn('[OfflineSync] Could not parse play payload:', parseErr);
          }
        }

        throw networkErr; /* re-throw for registerPlayCount's catch */
      }
    }

    /* All other requests — completely untouched */
    return _originalFetch(input, init);
  };

  console.info('[OfflineSync] fetch patched for offline play-count queuing.');

})();


/* =====================================================
   FLOATING GLASS NOW-PLAYING DOCK  (UI/UX)

   Self-contained persistent mini-player bar anchored at the
   bottom of the viewport while any song is active.
   Delegates transport directly to pbState, playPreviousSong(),
   and playNextSong() — zero duplication of playback logic.
   ===================================================== */

(function initNowPlayingDock() {
  const dock = document.getElementById('nowPlayingDock');
  const artEl = document.getElementById('npArt');
  const titleEl = document.getElementById('npTitle');
  const artistEl = document.getElementById('npArtist');
  const playPauseBtn = document.getElementById('npPlayPauseBtn');
  const playPauseIcon = document.getElementById('npPlayPauseIcon');
  const prevBtn = document.getElementById('npPrevBtn');
  const nextBtn = document.getElementById('npNextBtn');
  const jumpBtn = document.getElementById('npJumpBtn');
  const closeBtn = document.getElementById('npCloseBtn');
  const progressTrack = document.getElementById('npProgressTrack');
  const progressFill = document.getElementById('npProgressFill');
  const currentTimeEl = document.getElementById('npCurrentTime');
  const durationEl = document.getElementById('npDuration');

  if (!dock || !playPauseBtn) return;

  function formatTime(secs) {
    if (!isFinite(secs) || secs < 0) return '0:00';
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  }

  function getActiveAudio() {
    return pbState.nodes[pbState.index] || null;
  }

  function showDock() {
    dock.classList.add('np-visible');
    dock.removeAttribute('aria-hidden');
    document.body.classList.add('has-now-playing');
  }

  function hideDock() {
    dock.classList.remove('np-visible', 'np-playing');
    dock.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('has-now-playing');
  }

  let _lastDockSongKey = null;

  function songIdentity(song) {
    if (!song) return null;
    return `${song.id ?? song._id ?? ''}|${song.title || ''}|${song.artist || ''}`;
  }

  function syncDockMeta(song) {
    if (!song) return;
    const key = songIdentity(song);
    if (key === _lastDockSongKey) return;
    _lastDockSongKey = key;

    titleEl.textContent = song.title || 'Unknown Title';
    artistEl.textContent = song.artist || 'Unknown Artist';
    const hasArt = song.songArt && song.songArt.trim() !== '' &&
      !(song.songArt.includes('/video/upload/') && !song.songArt.match(/\.(jpg|jpeg|png|webp|gif)$/i));
    artEl.onerror = () => { artEl.onerror = null; artEl.src = BRAND_LOGO_ICON; };
    artEl.src = hasArt ? song.songArt : BRAND_LOGO_ICON;
  }

  function syncDockProgress(audio) {
    if (!audio) return;
    const dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    const cur = isFinite(audio.currentTime) ? audio.currentTime : 0;
    const pct = dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;
    progressFill.style.width = `${pct}%`;
    progressTrack.setAttribute('aria-valuenow', String(Math.round(pct)));
    currentTimeEl.textContent = formatTime(cur);
    durationEl.textContent = formatTime(dur);
  }

  function syncPlayState(isPlaying) {
    dock.classList.toggle('np-playing', isPlaying);
    playPauseIcon.className = isPlaying ? 'bi bi-pause-fill' : 'bi bi-play-fill';
    playPauseBtn.setAttribute('aria-label', isPlaying ? 'Pause' : 'Play');
  }

  /* Fired synchronously by wireAudioAutoplay right after pbState is updated */
  document.addEventListener('sjr:playbackstart', (e) => {
    const song = e.detail?.song || pbState.queue[pbState.index];
    const audio = e.detail?.audio || getActiveAudio();
    if (song) syncDockMeta(song);
    if (audio) syncDockProgress(audio);
    syncPlayState(true);
    showDock();
  });

  function handleStopOrPause(e) {
    const audio = e.target;
    if (!audio || !audio.classList?.contains('card-audio')) return;

    setTimeout(() => {
      /* Stay in 'playing' if another node (e.g. crossfade) is actively playing */
      for (const node of globalAudioRegistry) {
        if (!node.paused) {
          const activeSong = pbState.queue[pbState.index];
          if (activeSong) syncDockMeta(activeSong);
          syncPlayState(true);
          return;
        }
      }
      syncPlayState(false);
    }, 30);
  }

  document.addEventListener('pause', handleStopOrPause, true);
  document.addEventListener('ended', handleStopOrPause, true);

  document.addEventListener('timeupdate', (e) => {
    const audio = e.target;
    if (!audio || audio !== getActiveAudio()) return;
    const activeSong = pbState.queue[pbState.index];
    if (activeSong) syncDockMeta(activeSong);
    syncDockProgress(audio);
  }, true);

  document.addEventListener('loadedmetadata', (e) => {
    const audio = e.target;
    if (!audio || audio !== getActiveAudio()) return;
    const activeSong = pbState.queue[pbState.index];
    if (activeSong) syncDockMeta(activeSong);
    syncDockProgress(audio);
  }, true);

  /* Transport actions */
  playPauseBtn.addEventListener('click', () => {
    const audio = getActiveAudio();
    if (!audio) return;
    if (audio.paused) {
      resumeOrPlayAudio(audio);
    } else {
      audio.pause();
    }
  });

  prevBtn.addEventListener('click', () => playPreviousSong());
  nextBtn.addEventListener('click', () => {
    if (!playbackQueueFinished) playNextSong();
  });

  /* Click to jump smoothly to the currently-playing card */
  jumpBtn.addEventListener('click', () => {
    const audio = getActiveAudio();
    if (!audio) return;
    const ci = audio.dataset.cardIndex;
    const isRecent = String(ci).startsWith('recent-');
    if (isRecent) expandRecentSection();
    const grid = isRecent ? recentGrid : resultsGrid;
    const card = grid.querySelector(`.song-card[data-card-index="${ci}"]`);
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });

  /* Close dock & pause active playback */
  closeBtn.addEventListener('click', () => {
    const audio = getActiveAudio();
    if (audio && !audio.paused) audio.pause();
    document.dispatchEvent(new CustomEvent('sjr:dockclose'));
    hideDock();
  });

  /* Click-to-seek on the top progress track */
  progressTrack.addEventListener('click', (e) => {
    const audio = getActiveAudio();
    if (!audio || !isFinite(audio.duration) || audio.duration <= 0) return;
    const rect = progressTrack.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    _beginIntentionalTransition();
    audio.currentTime = ratio * audio.duration;
    syncDockProgress(audio);
  });

  progressTrack.addEventListener('keydown', (e) => {
    const audio = getActiveAudio();
    if (!audio || !isFinite(audio.duration) || audio.duration <= 0) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      _beginIntentionalTransition();
      audio.currentTime = Math.min(audio.duration, audio.currentTime + 5);
      syncDockProgress(audio);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      _beginIntentionalTransition();
      audio.currentTime = Math.max(0, audio.currentTime - 5);
      syncDockProgress(audio);
    }
  });

})();


/* =====================================================
   SYNCED LYRICS ENGINE  (LRCLIB + IndexedDB + Genius Fallback)

   Automatically fetches time-synced (.lrc) or plain lyrics
   when a track starts playing, displays live line-by-line
   lyrics on the Floating Glass Now-Playing Dock, and expands
   into a full frosted-glass synced lyrics sheet when clicked.

   Features:
     • 3-stage LRCLIB lookup (exact /get → /search → broad q)
     • In-memory + IndexedDB caching (offline-ready)
     • Per-track sync-offset nudge (-0.5s / reset / +0.5s)
     • Tap any synced line to seek directly to that timestamp
     • Auto-center active line (pauses briefly on manual scroll)
     • Click outside dock (or Escape) to smoothly collapse
     • "Search on Genius" fallback link for missing tracks
   ===================================================== */

(function initLyricsEngine() {
  const dock = document.getElementById('nowPlayingDock');
  const drawer = document.getElementById('npLyricsDrawer');
  const stripBtn = document.getElementById('npLyricsStrip');
  const stripLineEl = document.getElementById('npLyricsLine');
  const toggleBtn = document.getElementById('npLyricsToggleBtn');
  const collapseBtn = document.getElementById('npLyricsCollapseBtn');
  const bodyEl = document.getElementById('npLyricsBody');
  const badgeEl = document.getElementById('npLyricsBadge');
  const statusLabelEl = document.getElementById('npLyricsStatusLabel');
  const syncNudgeWrap = document.getElementById('npSyncNudge');
  const offsetMinusBtn = document.getElementById('npOffsetMinus');
  const offsetResetBtn = document.getElementById('npOffsetReset');
  const offsetPlusBtn = document.getElementById('npOffsetPlus');
  const cinemaBtn = document.getElementById('npCinemaBtn');
  const cinemaIcon = document.getElementById('npCinemaIcon');
  const cinemaBackdropImg = document.getElementById('npCinemaBackdropImg');
  const cinemaArtEl = document.getElementById('npCinemaArt');
  const cinemaTitleEl = document.getElementById('npCinemaTitle');
  const cinemaSubEl = document.getElementById('npCinemaSub');
  const wakeLockBtn = document.getElementById('npWakeLockBtn');
  const wakeLockIcon = document.getElementById('npWakeLockIcon');
  const wakeLockLabel = document.getElementById('npWakeLockLabel');
  const jumpBtn = document.getElementById('npJumpBtn');

  if (!dock || !drawer || !stripBtn || !bodyEl) return;

  const LRCLIB_BASE = 'https://lrclib.net/api';
  const LRCLIB_HEADERS = {
    'X-User-Agent': 'SJrMusic/2.0 (https://sjrmusic.vercel.app)',
  };
  const MISS_TTL_MS = 24 * 60 * 60 * 1000; /* retry "not found" after 24 h */
  const NUDGE_STEP = 0.5; /* seconds */
  const MAX_OFFSET = 15;  /* clamp to ±15 s */

  /* In-memory cache: lyricsKey -> record */
  const memCache = new Map();

  const LS_WAKELOCK_KEY = 'sjrmusic_cinema_wakelock';
  const supportsWakeLock = typeof navigator !== 'undefined' && 'wakeLock' in navigator;

  function loadWakeLockPref() {
    try { return localStorage.getItem(LS_WAKELOCK_KEY) !== 'false'; } catch { return true; }
  }

  /* Current active track lyrics state */
  const state = {
    song: null,
    audio: null,
    lyricsKey: null,
    mode: 'idle',        /* 'idle' | 'loading' | 'synced' | 'plain' | 'instrumental' | 'empty' */
    lines: [],           /* [{ time: number, text: string, isInterlude: boolean }] */
    plainLyrics: '',
    activeIdx: -1,
    offsetSec: 0,        /* +seconds delays lyrics later; -seconds pulls lyrics earlier */
    expanded: false,
    cinema: false,
    wakeLock: null,
    wakeLockPref: loadWakeLockPref(),
    abortCtrl: null,
    syncTimer: null,
    userScrollUntil: 0,  /* timestamp until which auto-scroll yields to manual scrolling */
    lastStripText: '',
  };

  /* ── Metadata Normalization Helpers ────────────────────────────────────── */

  function makeLyricsKey(song) {
    return `${normalize(song?.title || '')}|${normalize(song?.artist || '')}`;
  }

  function cleanTrackTitle(raw = '') {
    return String(raw)
      .replace(/[\(\[\{]\s*(feat\.?|ft\.?|featuring|with|prod\.?|official|audio|video|lyrics?|visualizer|clean|explicit|remix\s*audio)[^)\]\}]*[\)\]\}]/gi, '')
      .replace(/\s+(feat\.?|ft\.?|featuring)\s+.*$/i, '')
      .replace(/\s*[-–—]\s*(official\s*(audio|video|lyric\s*video)|single|audio|lyrics?)\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function cleanArtistName(raw = '') {
    return String(raw)
      .replace(/\s+(feat\.?|ft\.?|featuring)\s+.*$/i, '')
      .replace(/\s*[,&/×x]\s+.*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function tokenSet(str = '') {
    return new Set(
      String(str)
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(t => t.length > 1)
    );
  }

  function overlapRatio(a, b) {
    const sa = tokenSet(a);
    const sb = tokenSet(b);
    if (sa.size === 0 || sb.size === 0) return 0;
    let hits = 0;
    for (const t of sa) { if (sb.has(t)) hits++; }
    return hits / Math.max(sa.size, sb.size);
  }

  function buildGeniusSearchUrl(song) {
    const artist = cleanArtistName(song?.artist || '');
    const title = cleanTrackTitle(song?.title || '');
    const q = `${artist} ${title}`.trim() || (song?.title || '');
    return `https://genius.com/search?q=${encodeURIComponent(q)}`;
  }

  /* ── LRC Parser ────────────────────────────────────────────────────────── */

  /**
   * Parses standard and multi-timestamp LRC text into a chronologically sorted
   * array of { time, text, isInterlude } objects.
   */
  function parseLRC(lrcText = '') {
    if (!lrcText || typeof lrcText !== 'string') return [];

    const rawLines = lrcText.split(/\r?\n/);
    let fileOffsetSec = 0;
    const entries = [];

    const offsetTagRe = /^\[offset:\s*([+-]?\d+)\s*\]$/i;
    const timeTagRe = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

    for (const raw of rawLines) {
      const trimmed = raw.trim();
      if (!trimmed) continue;

      const offsetMatch = trimmed.match(offsetTagRe);
      if (offsetMatch) {
        /* Standard LRC [offset:ms]: positive = earlier, so subtract in seconds */
        fileOffsetSec = -(parseInt(offsetMatch[1], 10) || 0) / 1000;
        continue;
      }

      const times = [];
      let match;
      timeTagRe.lastIndex = 0;
      while ((match = timeTagRe.exec(trimmed)) !== null) {
        const mins = parseInt(match[1], 10);
        const secs = parseInt(match[2], 10);
        const fracRaw = match[3] || '0';
        const frac = fracRaw.length === 3
          ? parseInt(fracRaw, 10) / 1000
          : fracRaw.length === 2
            ? parseInt(fracRaw, 10) / 100
            : parseInt(fracRaw, 10) / 10;
        times.push(Math.max(0, mins * 60 + secs + frac + fileOffsetSec));
      }

      if (times.length === 0) continue; /* metadata tag like [ar:...] or plain text */

      const text = trimmed.replace(timeTagRe, '').trim();
      const isInterlude = text === '' || /^[•·♪♫.\-–—\s]+$/.test(text);

      for (const t of times) {
        entries.push({
          time: t,
          text: isInterlude ? '• • •' : text,
          isInterlude,
        });
      }
    }

    entries.sort((a, b) => a.time - b.time);

    /* Deduplicate consecutive interludes */
    const cleaned = [];
    for (const entry of entries) {
      const prev = cleaned[cleaned.length - 1];
      if (entry.isInterlude && (!prev || prev.isInterlude)) continue;
      cleaned.push(entry);
    }
    return cleaned;
  }

  /* ── LRCLIB Multi-Stage Fetcher ────────────────────────────────────────── */

  function scoreCandidate(item, cleanTitle, cleanArtist, fullArtist, duration) {
    if (!item || (!item.syncedLyrics && !item.plainLyrics && !item.instrumental)) return -1;

    const candTitle = normalize(item.trackName || item.name || '');
    const candArtist = normalize(item.artistName || '');
    const normTitle = normalize(cleanTitle);
    const normArtist = normalize(cleanArtist);

    const titleExact = candTitle === normTitle;
    const titleSub = normTitle && (candTitle.includes(normTitle) || normTitle.includes(candTitle));
    const titleSim = overlapRatio(cleanTitle, item.trackName || item.name || '');

    const artistExact = candArtist === normArtist;
    const artistSub = normArtist && (candArtist.includes(normArtist) || normArtist.includes(candArtist));
    const artistSim = Math.max(
      overlapRatio(cleanArtist, item.artistName || ''),
      overlapRatio(fullArtist, item.artistName || '')
    );

    /* Strict gate so we never show lyrics for the wrong song */
    if (!titleExact && !titleSub && titleSim < 0.5) return -1;
    if (!artistExact && !artistSub && artistSim < 0.4) return -1;

    let score = 0;
    if (item.syncedLyrics) score += 120;
    else if (item.plainLyrics) score += 40;
    else if (item.instrumental) score += 20;

    if (titleExact) score += 45;
    else if (titleSub) score += 28;
    else score += Math.round(titleSim * 25);

    if (artistExact) score += 45;
    else if (artistSub) score += 28;
    else score += Math.round(artistSim * 25);

    if (isFinite(duration) && duration > 0 && isFinite(item.duration) && item.duration > 0) {
      const diff = Math.abs(duration - item.duration);
      if (diff <= 3) score += 35;
      else if (diff <= 8) score += 20;
      else if (diff <= 15) score += 8;
      else if (diff > 35) score -= 25;
    }

    return score;
  }

  function pickBestCandidate(list, cleanTitle, cleanArtist, fullArtist, duration) {
    if (!Array.isArray(list) || list.length === 0) return null;
    let best = null;
    let bestScore = -1;
    for (const item of list) {
      const sc = scoreCandidate(item, cleanTitle, cleanArtist, fullArtist, duration);
      if (sc > bestScore) {
        bestScore = sc;
        best = item;
      }
    }
    return best;
  }

  async function fetchFromLRCLIB(song, audio, signal) {
    const title = cleanTrackTitle(song.title || '');
    const artist = cleanArtistName(song.artist || '');
    const fullArtist = [song.artist, song.featuring].filter(Boolean).join(' ');
    const album = (song.album || '').trim();
    const duration = (audio && isFinite(audio.duration) && audio.duration > 0)
      ? Math.round(audio.duration)
      : null;

    if (!title) return null;

    /* Stage 1: Exact metadata lookup (/api/get) */
    let plainFallback = null;
    if (artist) {
      try {
        const params = new URLSearchParams({ track_name: title, artist_name: artist });
        if (album) params.set('album_name', album);
        if (duration) params.set('duration', String(duration));

        const res = await fetch(`${LRCLIB_BASE}/get?${params.toString()}`, {
          headers: LRCLIB_HEADERS,
          signal,
        });
        if (res.ok) {
          const exact = await res.json();
          if (exact?.syncedLyrics || exact?.instrumental) return exact;
          if (exact?.plainLyrics) plainFallback = exact;
        }
      } catch (err) {
        if (err.name === 'AbortError') throw err;
      }
    }

    /* Stage 2: Structured search (/api/search?track_name=&artist_name=) */
    if (artist) {
      try {
        const params = new URLSearchParams({ track_name: title, artist_name: artist });
        const res = await fetch(`${LRCLIB_BASE}/search?${params.toString()}`, {
          headers: LRCLIB_HEADERS,
          signal,
        });
        if (res.ok) {
          const list = await res.json();
          const best = pickBestCandidate(list, title, artist, fullArtist, duration);
          if (best?.syncedLyrics || best?.instrumental) return best;
          if (best?.plainLyrics && !plainFallback) plainFallback = best;
        }
      } catch (err) {
        if (err.name === 'AbortError') throw err;
      }
    }

    /* Stage 3: Broad keyword search (/api/search?q=) */
    try {
      const q = `${artist} ${title}`.trim();
      const res = await fetch(`${LRCLIB_BASE}/search?q=${encodeURIComponent(q)}`, {
        headers: LRCLIB_HEADERS,
        signal,
      });
      if (res.ok) {
        const list = await res.json();
        const best = pickBestCandidate(list, title, artist, fullArtist, duration);
        if (best?.syncedLyrics || best?.instrumental) return best;
        if (best?.plainLyrics && !plainFallback) plainFallback = best;
      }
    } catch (err) {
      if (err.name === 'AbortError') throw err;
    }

    return plainFallback;
  }

  /* ── Cache Helpers (Memory + IndexedDB with non-blocking timeout) ──────── */

  function withTimeout(promise, ms, fallback = null) {
    return new Promise(resolve => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) { settled = true; resolve(fallback); }
      }, ms);
      Promise.resolve(promise)
        .then(val => { if (!settled) { settled = true; clearTimeout(timer); resolve(val); } })
        .catch(() => { if (!settled) { settled = true; clearTimeout(timer); resolve(fallback); } });
    });
  }

  async function readCache(lyricsKey) {
    if (memCache.has(lyricsKey)) return memCache.get(lyricsKey);
    if (typeof SJrIDB !== 'undefined' && typeof SJrIDB.getLyrics === 'function') {
      /* Guard with 400ms timeout so a blocked IDB v1→v2 upgrade in another tab
         or restricted private-mode storage can NEVER stall lyrics fetching. */
      const rec = await withTimeout(SJrIDB.getLyrics(lyricsKey), 400, null);
      if (rec) {
        if (rec.source === 'none') {
          const age = Date.now() - new Date(rec.cachedAt || 0).getTime();
          if (age > MISS_TTL_MS) return null;
        }
        memCache.set(lyricsKey, rec);
        return rec;
      }
    }
    return null;
  }

  function writeCache(record) {
    memCache.set(record.lyricsKey, record);
    if (typeof SJrIDB !== 'undefined' && typeof SJrIDB.putLyrics === 'function') {
      /* Non-blocking background write — never delay rendering lyrics on IDB */
      SJrIDB.putLyrics(record).catch(() => { });
    }
  }

  function persistOffset(lyricsKey, offsetSec) {
    const cached = memCache.get(lyricsKey);
    if (cached) cached.offsetSec = offsetSec;
    if (typeof SJrIDB !== 'undefined' && typeof SJrIDB.updateLyricsOffset === 'function') {
      SJrIDB.updateLyricsOffset(lyricsKey, offsetSec).catch(() => { });
    }
  }

  /* ── UI Rendering Helpers ──────────────────────────────────────────────── */

  function formatOffset(sec) {
    const rounded = Math.round(sec * 10) / 10;
    if (rounded === 0) return '0.0s';
    return `${rounded > 0 ? '+' : '−'}${Math.abs(rounded).toFixed(1)}s`;
  }

  function updateOffsetUI() {
    if (!syncNudgeWrap) return;
    const isSynced = state.mode === 'synced';
    syncNudgeWrap.classList.toggle('d-none', !isSynced);
    if (!isSynced) return;
    offsetResetBtn.textContent = formatOffset(state.offsetSec);
    offsetResetBtn.classList.toggle('is-shifted', Math.abs(state.offsetSec) >= 0.05);
  }

  function setStripText(text, { muted = false, animate = true } = {}) {
    if (!text) {
      stripBtn.classList.add('d-none');
      state.lastStripText = '';
      return;
    }
    stripBtn.classList.remove('d-none');
    stripLineEl.classList.toggle('is-muted', muted);
    if (text === state.lastStripText) return;
    state.lastStripText = text;
    stripLineEl.textContent = text;

    if (animate) {
      stripLineEl.classList.remove('lyric-animate');
      void stripLineEl.offsetWidth; /* force reflow for smooth keyframe retrigger */
      stripLineEl.classList.add('lyric-animate');
    }
  }

  function setBadge(label, variant = '') {
    statusLabelEl.textContent = label;
    badgeEl.className = 'np-lyrics-badge' + (variant ? ` ${variant}` : '');
  }

  function setToggleVisual({ loading = false, available = false } = {}) {
    if (!toggleBtn) return;
    toggleBtn.classList.toggle('is-loading', loading);
    toggleBtn.classList.toggle('has-lyrics', available);
  }

  function renderDrawerContent() {
    const song = state.song;
    const geniusUrl = buildGeniusSearchUrl(song);
    const isScrollable = (state.mode === 'synced' && state.lines.length > 0) ||
      (state.mode === 'plain' && !!state.plainLyrics);
    bodyEl.classList.toggle('is-scrollable-lyrics', isScrollable);

    if (state.mode === 'loading') {
      setBadge('Searching…');
      updateOffsetUI();
      setToggleVisual({ loading: true, available: false });
      bodyEl.innerHTML = `
        <div class="np-lyrics-state">
          <div class="np-lyrics-spinner" aria-hidden="true"></div>
          <span>Finding synced lyrics for <strong>${escHtml(song?.title || 'track')}</strong>…</span>
        </div>`;
      return;
    }

    if (state.mode === 'synced' && state.lines.length > 0) {
      setBadge('Synced Lyrics', 'is-synced');
      updateOffsetUI();
      setToggleVisual({ loading: false, available: true });

      const linesHtml = state.lines.map((line, i) => `
        <button type="button"
          class="np-lyric-line${line.isInterlude ? ' is-interlude' : ''}"
          data-lyric-idx="${i}"
          data-lyric-time="${line.time.toFixed(3)}"
          title="Jump to ${Math.floor(line.time / 60)}:${String(Math.floor(line.time % 60)).padStart(2, '0')}">
          ${escHtml(line.text)}
        </button>`).join('');

      bodyEl.innerHTML = `
        <div class="np-lyrics-list">${linesHtml}</div>
        <div class="np-lyrics-footer">
          <span>Synced via LRCLIB &bull; Tap any line to seek</span>
          <a href="${escAttr(geniusUrl)}" target="_blank" rel="noopener noreferrer" class="np-lyrics-footer-link">
            View on Genius <i class="bi bi-box-arrow-up-right"></i>
          </a>
        </div>`;
      bodyEl.scrollTop = 0;
      return;
    }

    if (state.mode === 'plain' && state.plainLyrics) {
      setBadge('Plain Lyrics', 'is-plain');
      updateOffsetUI();
      setToggleVisual({ loading: false, available: true });

      bodyEl.innerHTML = `
        <div class="np-lyric-plain">${escHtml(state.plainLyrics.trim())}</div>
        <div class="np-lyrics-footer">
          <span>Unsynced lyrics via LRCLIB</span>
          <a href="${escAttr(geniusUrl)}" target="_blank" rel="noopener noreferrer" class="np-lyrics-footer-link">
            View on Genius <i class="bi bi-box-arrow-up-right"></i>
          </a>
        </div>`;
      bodyEl.scrollTop = 0;
      return;
    }

    if (state.mode === 'instrumental') {
      setBadge('Instrumental', 'is-plain');
      updateOffsetUI();
      setToggleVisual({ loading: false, available: true });

      bodyEl.innerHTML = `
        <div class="np-lyrics-state">
          <i class="bi bi-soundwave"></i>
          <span><strong>Instrumental Track</strong></span>
          <span class="np-lyrics-state-sub">Sit back and enjoy the music — no vocal lyrics for this track.</span>
        </div>`;
      return;
    }

    /* 'empty' — not found */
    setBadge('Lyrics Unavailable');
    updateOffsetUI();
    setToggleVisual({ loading: false, available: false });

    bodyEl.innerHTML = `
      <div class="np-lyrics-state">
        <i class="bi bi-music-note-list"></i>
        <span><strong>No synced lyrics found</strong></span>
        <span class="np-lyrics-state-sub">
          We couldn't find lyrics for "${escHtml(song?.title || 'this song')}" in LRCLIB yet.
        </span>
        <a href="${escAttr(geniusUrl)}" target="_blank" rel="noopener noreferrer" class="np-genius-btn">
          <i class="bi bi-search"></i>
          <span>Search on Genius</span>
          <i class="bi bi-box-arrow-up-right" style="font-size:.75rem"></i>
        </a>
      </div>`;
  }

  /* ── Binary Search & Line Synchronization ──────────────────────────────── */

  function findActiveLineIndex(lines, effectiveTime) {
    if (!lines.length) return -1;
    if (effectiveTime < lines[0].time) return -1;

    let lo = 0;
    let hi = lines.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].time <= effectiveTime) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  function centerActiveLineInDrawer(lineEl, instant = false) {
    if (!state.expanded || !lineEl) return;
    if (!instant && performance.now() < state.userScrollUntil) return;

    const targetTop = lineEl.offsetTop - (bodyEl.clientHeight / 2) + (lineEl.clientHeight / 2);
    bodyEl.scrollTo({
      top: Math.max(0, targetTop),
      behavior: instant ? 'auto' : 'smooth',
    });
  }

  function syncActiveLyric(forceScroll = false) {
    if (state.mode !== 'synced' || !state.audio || state.lines.length === 0) return;

    /* Positive offsetSec shifts lyrics LATER → effectiveTime = currentTime - offsetSec */
    const effectiveTime = state.audio.currentTime - state.offsetSec;
    const idx = findActiveLineIndex(state.lines, effectiveTime);

    if (idx === state.activeIdx && !forceScroll) return;
    state.activeIdx = idx;

    /* Update compact single-line ticker */
    if (idx === -1) {
      const firstVocal = state.lines.find(l => !l.isInterlude);
      setStripText(firstVocal ? `♪ ${firstVocal.text}` : '♪ Instrumental intro…', { muted: true });
    } else {
      const current = state.lines[idx];
      if (current.isInterlude) {
        setStripText('♪  •  •  •', { muted: true });
      } else {
        setStripText(current.text, { muted: false });
      }
    }

    /* Update expanded drawer line highlights + center scroll */
    const lineEls = bodyEl.querySelectorAll('.np-lyric-line');
    let activeEl = null;
    lineEls.forEach((el, i) => {
      el.classList.toggle('is-past', idx >= 0 && i < idx);
      const isNow = i === idx;
      el.classList.toggle('is-active', isNow);
      if (isNow) activeEl = el;
    });

    if (activeEl) centerActiveLineInDrawer(activeEl, forceScroll);
  }

  function startSyncLoop() {
    stopSyncLoop();
    if (state.mode !== 'synced') return;
    state.syncTimer = setInterval(() => {
      if (!state.audio || state.audio.paused) return;
      syncActiveLyric(false);
    }, 120);
  }

  function stopSyncLoop() {
    if (state.syncTimer !== null) {
      clearInterval(state.syncTimer);
      state.syncTimer = null;
    }
  }

  /* ── Expand / Collapse Controls ────────────────────────────────────────── */

  function expandLyrics() {
    if (state.expanded) return;
    state.expanded = true;
    dock.classList.add('np-lyrics-expanded');
    drawer.setAttribute('aria-hidden', 'false');
    stripBtn.setAttribute('aria-expanded', 'true');
    toggleBtn?.setAttribute('aria-expanded', 'true');
    state.userScrollUntil = 0;

    /* Center the active lyric line once the drawer expansion starts */
    if (state.mode === 'synced') {
      requestAnimationFrame(() => syncActiveLyric(true));
      setTimeout(() => syncActiveLyric(true), 260);
    }
  }

  /* ── Screen Wake Lock API (keeps screen awake in Cinema Mode) ──────────── */

  function syncWakeLockUI() {
    if (!wakeLockBtn) return;
    const showPill = state.cinema && supportsWakeLock;
    wakeLockBtn.classList.toggle('d-none', !showPill);
    if (!showPill) return;

    const isHeld = !!state.wakeLock && !state.wakeLock.released;
    const isEnabled = state.wakeLockPref;
    wakeLockBtn.classList.toggle('is-awake', isEnabled && isHeld);
    wakeLockBtn.setAttribute('aria-pressed', isEnabled ? 'true' : 'false');
    if (wakeLockIcon) {
      wakeLockIcon.className = isEnabled ? 'bi bi-sun-fill' : 'bi bi-moon-stars';
    }
    if (wakeLockLabel) {
      wakeLockLabel.textContent = isEnabled ? (isHeld ? 'Awake' : 'Awake On') : 'Auto-Sleep';
    }
    wakeLockBtn.title = isEnabled
      ? 'Screen Wake Lock active — click to allow screen sleep'
      : 'Screen Wake Lock paused — click to keep screen awake';
  }

  async function acquireWakeLock() {
    if (!supportsWakeLock || !state.cinema || !state.wakeLockPref) return;
    if (document.visibilityState !== 'visible') return;
    if (state.wakeLock && !state.wakeLock.released) { syncWakeLockUI(); return; }

    try {
      const sentinel = await navigator.wakeLock.request('screen');
      state.wakeLock = sentinel;
      sentinel.addEventListener('release', () => {
        if (state.wakeLock === sentinel) state.wakeLock = null;
        syncWakeLockUI();
      });
      syncWakeLockUI();
      console.info('[Cinema] Screen Wake Lock acquired.');
    } catch (err) {
      console.warn('[Cinema] Screen Wake Lock unavailable:', err?.message || err);
      syncWakeLockUI();
    }
  }

  async function releaseWakeLock() {
    const sentinel = state.wakeLock;
    state.wakeLock = null;
    if (sentinel && !sentinel.released) {
      try { await sentinel.release(); } catch { /* ignore */ }
      console.info('[Cinema] Screen Wake Lock released.');
    }
    syncWakeLockUI();
  }

  function refreshWakeLock() {
    const shouldHold = state.cinema &&
      state.wakeLockPref &&
      document.visibilityState === 'visible' &&
      state.audio &&
      !state.audio.paused;

    if (shouldHold) acquireWakeLock();
    else releaseWakeLock();
  }

  /* ── Cinema Mode Metadata & Ambient Backdrop Sync ──────────────────────── */

  function syncCinemaMeta(song) {
    if (!song) return;
    if (cinemaTitleEl) cinemaTitleEl.textContent = song.title || 'Unknown Title';
    if (cinemaSubEl) {
      const parts = [song.artist || 'Unknown Artist'];
      if (song.album && song.album.trim()) parts.push(song.album.trim());
      cinemaSubEl.textContent = parts.join(' • ');
    }

    const hasArt = song.songArt && song.songArt.trim() !== '' &&
      !(song.songArt.includes('/video/upload/') && !song.songArt.match(/\.(jpg|jpeg|png|webp|gif)$/i));

    if (cinemaArtEl) {
      cinemaArtEl.onerror = () => {
        cinemaArtEl.onerror = null;
        cinemaArtEl.src = BRAND_LOGO_ICON;
        if (cinemaBackdropImg) cinemaBackdropImg.style.backgroundImage = 'none';
      };
      cinemaArtEl.src = hasArt ? song.songArt : BRAND_LOGO_ICON;
    }

    if (cinemaBackdropImg) {
      cinemaBackdropImg.style.backgroundImage = hasArt
        ? `url("${song.songArt.replace(/"/g, '\\"')}")`
        : 'none';
    }
  }

  /* ── Expand / Collapse & Cinema Mode Controls ──────────────────────────── */

  function enterCinemaMode() {
    if (!state.expanded) expandLyrics();
    if (state.cinema) return;

    state.cinema = true;
    dock.classList.add('np-cinema-mode');
    document.body.classList.add('cinema-mode-open');

    if (cinemaBtn) {
      cinemaBtn.setAttribute('aria-pressed', 'true');
      cinemaBtn.setAttribute('aria-label', 'Exit Full-Screen Cinema Mode');
      cinemaBtn.title = 'Exit Cinema Mode';
    }
    if (cinemaIcon) cinemaIcon.className = 'bi bi-fullscreen-exit';

    if (state.song) syncCinemaMeta(state.song);
    syncWakeLockUI();
    refreshWakeLock();

    state.userScrollUntil = 0;
    if (state.mode === 'synced') {
      requestAnimationFrame(() => syncActiveLyric(true));
      setTimeout(() => syncActiveLyric(true), 240);
    }
  }

  function exitCinemaMode() {
    if (!state.cinema) return;

    state.cinema = false;
    dock.classList.remove('np-cinema-mode');
    document.body.classList.remove('cinema-mode-open');

    if (cinemaBtn) {
      cinemaBtn.setAttribute('aria-pressed', 'false');
      cinemaBtn.setAttribute('aria-label', 'Enter Full-Screen Cinema Mode');
      cinemaBtn.title = 'Cinema Mode (Full Screen)';
    }
    if (cinemaIcon) cinemaIcon.className = 'bi bi-arrows-fullscreen';

    releaseWakeLock();

    state.userScrollUntil = 0;
    if (state.expanded && state.mode === 'synced') {
      requestAnimationFrame(() => syncActiveLyric(true));
      setTimeout(() => syncActiveLyric(true), 260);
    }
  }

  function toggleCinemaMode() {
    if (state.cinema) exitCinemaMode();
    else enterCinemaMode();
  }

  function collapseLyrics() {
    if (state.cinema) exitCinemaMode();
    if (!state.expanded) return;
    state.expanded = false;
    dock.classList.remove('np-lyrics-expanded');
    drawer.setAttribute('aria-hidden', 'true');
    stripBtn.setAttribute('aria-expanded', 'false');
    toggleBtn?.setAttribute('aria-expanded', 'false');
  }

  function toggleLyrics() {
    if (state.expanded) collapseLyrics();
    else expandLyrics();
  }

  /* ── Apply Loaded Record to State & UI ─────────────────────────────────── */

  function applyLyricsRecord(record) {
    state.offsetSec = typeof record?.offsetSec === 'number' ? record.offsetSec : 0;
    state.activeIdx = -1;
    state.lines = [];
    state.plainLyrics = '';

    if (record?.syncedLyrics) {
      const parsed = parseLRC(record.syncedLyrics);
      if (parsed.length > 0) {
        state.mode = 'synced';
        state.lines = parsed;
        renderDrawerContent();
        syncActiveLyric(true);
        startSyncLoop();
        return;
      }
    }

    if (record?.plainLyrics && record.plainLyrics.trim()) {
      state.mode = 'plain';
      state.plainLyrics = record.plainLyrics;
      stopSyncLoop();
      renderDrawerContent();
      setStripText('Lyrics available — tap to read full lyrics', { muted: true });
      return;
    }

    if (record?.instrumental) {
      state.mode = 'instrumental';
      stopSyncLoop();
      renderDrawerContent();
      setStripText('Instrumental track', { muted: true });
      return;
    }

    state.mode = 'empty';
    stopSyncLoop();
    renderDrawerContent();
    setStripText('No synced lyrics — tap to search on Genius', { muted: true });
  }

  /* ── Load Lyrics for Active Song ───────────────────────────────────────── */

  async function loadLyricsForSong(song, audio) {
    if (!song) return;

    const key = makeLyricsKey(song);
    const sameTrack = key === state.lyricsKey && state.mode !== 'idle';

    state.song = song;
    state.audio = audio;
    syncCinemaMeta(song);
    refreshWakeLock();

    /* Same track resumed — just keep syncing without re-fetching */
    if (sameTrack) {
      if (state.mode === 'synced') {
        syncActiveLyric(false);
        startSyncLoop();
      }
      return;
    }

    /* Cancel any previous in-flight request */
    if (state.abortCtrl) {
      state.abortCtrl.abort();
      state.abortCtrl = null;
    }
    stopSyncLoop();

    state.lyricsKey = key;
    state.activeIdx = -1;
    state.lines = [];
    state.plainLyrics = '';
    state.offsetSec = 0;

    /* 1. Check cache (memory → IndexedDB) */
    const cached = await readCache(key);
    if (cached && state.lyricsKey === key) {
      applyLyricsRecord(cached);
      return;
    }

    /* Offline with no cached lyrics — don't poison cache with a miss */
    if (!navigator.onLine) {
      applyLyricsRecord({ lyricsKey: key, source: 'none', offsetSec: 0 });
      return;
    }

    /* 2. Show subtle loading state */
    state.mode = 'loading';
    renderDrawerContent();
    setStripText('Finding synced lyrics…', { muted: true });

    const ctrl = new AbortController();
    state.abortCtrl = ctrl;

    try {
      const result = await fetchFromLRCLIB(song, audio, ctrl.signal);
      if (ctrl.signal.aborted || state.lyricsKey !== key) return;

      const record = {
        lyricsKey: key,
        syncedLyrics: result?.syncedLyrics || null,
        plainLyrics: result?.plainLyrics || null,
        instrumental: !!result?.instrumental,
        source: result ? 'lrclib' : 'none',
        offsetSec: 0,
        cachedAt: new Date().toISOString(),
      };

      if (result || navigator.onLine) writeCache(record);
      if (state.lyricsKey === key) applyLyricsRecord(record);
    } catch (err) {
      if (err?.name === 'AbortError') return;
      console.warn('[Lyrics] LRCLIB lookup failed:', err?.message || err);
      if (state.lyricsKey === key) {
        applyLyricsRecord({ lyricsKey: key, source: 'none', offsetSec: 0 });
      }
    } finally {
      if (state.abortCtrl === ctrl) state.abortCtrl = null;
    }
  }

  /* ── Event Wiring ──────────────────────────────────────────────────────── */

  /* Trigger automatic lyrics fetch whenever a song starts playing */
  document.addEventListener('sjr:playbackstart', (e) => {
    const song = e.detail?.song || pbState.queue[pbState.index];
    const audio = e.detail?.audio || pbState.nodes[pbState.index];
    if (song && audio) loadLyricsForSong(song, audio);
  });

  /* Stop high-frequency sync timer while paused or ended */
  function handlePauseOrEnd(e) {
    if (!e.target?.classList?.contains('card-audio')) return;
    setTimeout(() => {
      for (const node of globalAudioRegistry) {
        if (!node.paused) return;
      }
      stopSyncLoop();
      refreshWakeLock();
    }, 40);
  }
  document.addEventListener('pause', handlePauseOrEnd, true);
  document.addEventListener('ended', handlePauseOrEnd, true);

  /* Re-acquire wake lock when tab becomes visible again in Cinema Mode */
  document.addEventListener('visibilitychange', () => {
    refreshWakeLock();
  });

  window.addEventListener('pagehide', () => {
    releaseWakeLock();
  });

  /* Immediate sync on audio timeupdate & seeked */
  document.addEventListener('timeupdate', (e) => {
    if (e.target === state.audio) syncActiveLyric(false);
  }, true);

  document.addEventListener('seeked', (e) => {
    if (e.target === state.audio) {
      state.userScrollUntil = 0;
      syncActiveLyric(true);
    }
  }, true);

  /* Collapse when dock is closed */
  document.addEventListener('sjr:dockclose', () => {
    stopSyncLoop();
    collapseLyrics();
  });

  /* Click on compact lyric strip or lyrics icon expands/toggles drawer */
  stripBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    expandLyrics();
  });

  toggleBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleLyrics();
  });

  collapseBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    collapseLyrics();
  });

  cinemaBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleCinemaMode();
  });

  wakeLockBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.wakeLockPref = !state.wakeLockPref;
    try { localStorage.setItem(LS_WAKELOCK_KEY, String(state.wakeLockPref)); } catch { /* quota */ }
    refreshWakeLock();
    syncWakeLockUI();
  });

  /* Clicking track identity while in Cinema Mode exits full screen so scrolling to card is visible */
  jumpBtn?.addEventListener('click', () => {
    if (state.cinema) collapseLyrics();
  });

  /* Collapse when clicking anywhere outside the Floating Glass Now-Playing Dock */
  document.addEventListener('pointerdown', (e) => {
    if (!state.expanded || state.cinema) return;
    if (dock.contains(e.target)) return;
    collapseLyrics();
  });

  /* Keyboard shortcuts: Escape steps out of Cinema Mode → Drawer → Compact; Space toggles play in Cinema */
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (state.cinema) {
        exitCinemaMode();
      } else if (state.expanded) {
        collapseLyrics();
      }
      return;
    }

    if (state.cinema && e.key === ' ') {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'A') return;
      if (state.audio) {
        e.preventDefault();
        if (state.audio.paused) state.audio.play().catch(() => { });
        else state.audio.pause();
      }
    }
  });

  /* Tap any synced lyric line to seek the song directly to that line */
  bodyEl.addEventListener('click', (e) => {
    const lineBtn = e.target.closest('.np-lyric-line');
    if (!lineBtn || !state.audio) return;
    const rawTime = parseFloat(lineBtn.dataset.lyricTime);
    if (!isFinite(rawTime)) return;

    const targetTime = Math.max(0, rawTime + state.offsetSec);
    const maxTime = isFinite(state.audio.duration) ? state.audio.duration : targetTime;
    _beginIntentionalTransition();
    state.audio.currentTime = Math.min(maxTime, targetTime);
    if (state.audio.paused) {
      state.audio.play().catch(err => console.warn('[Lyrics] seek-play blocked:', err));
    }
    state.userScrollUntil = 0;
    syncActiveLyric(true);
  });

  /* Pause auto-scroll briefly while user manually scrolls the lyrics sheet */
  const markManualScroll = () => {
    state.userScrollUntil = performance.now() + 3500;
  };
  bodyEl.addEventListener('wheel', markManualScroll, { passive: true });
  bodyEl.addEventListener('touchstart', markManualScroll, { passive: true });

  /* Sync-offset nudge buttons (-0.5s / reset / +0.5s) */
  function adjustOffset(delta) {
    if (state.mode !== 'synced') return;
    const next = Math.max(-MAX_OFFSET, Math.min(MAX_OFFSET, Math.round((state.offsetSec + delta) * 10) / 10));
    state.offsetSec = next;
    updateOffsetUI();
    state.userScrollUntil = 0;
    syncActiveLyric(true);
    if (state.lyricsKey) persistOffset(state.lyricsKey, next);
  }

  offsetMinusBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    adjustOffset(-NUDGE_STEP);
  });

  offsetPlusBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    adjustOffset(NUDGE_STEP);
  });

  offsetResetBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.mode !== 'synced' || state.offsetSec === 0) return;
    state.offsetSec = 0;
    updateOffsetUI();
    state.userScrollUntil = 0;
    syncActiveLyric(true);
    if (state.lyricsKey) persistOffset(state.lyricsKey, 0);
  });

})();
