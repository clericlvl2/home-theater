import type { AppStatus, CatalogEntry, ConfigureResult, VideoDetails, VideoEntry } from '../app.ts';
import type { FolderError, SetupWarning } from '../checks.ts';
import type { Candidate, Details, TitleMatch } from '../state.ts';
import { type InterfaceLanguage, TEXTS, type Texts } from './texts.ts';

const POLL_MS = 1500;
const LANGUAGE_KEY = 'interface-language';
const LANGUAGES: InterfaceLanguage[] = ['ru', 'en'];
const TABS = ['watch', 'settings', 'catalog'] as const;

type View = 'watch' | 'settings' | 'subtitles' | 'catalog' | 'video';

type PageState = {
  view: View;
  status: AppStatus | null;
  link: 'ok' | 'off' | 'lost';
  busy: keyof Texts['busy'] | null;
  folder: string | null;
  language: string | null;
  folderError: FolderError | null;
  warnings: SetupWarning[];
  login: string;
  formError: keyof Texts['formErrors'] | null;
  videos: CatalogEntry[] | null;
  query: string;
  isUnmatchedOnly: boolean;
  video: VideoDetails | null;
  isSearchOpen: boolean;
  filmQuery: string;
  results: Candidate[] | 'loading' | 'failed';
  chosen: Candidate | null;
  catalogScroll: number;
};

const page: PageState = {
  view: 'watch',
  status: null,
  link: 'ok',
  busy: null,
  folder: null,
  language: null,
  folderError: null,
  warnings: [],
  login: '',
  formError: null,
  videos: null,
  query: '',
  isUnmatchedOnly: false,
  video: null,
  isSearchOpen: false,
  filmQuery: '',
  results: [],
  chosen: null,
  catalogScroll: 0,
};

let shown = '';
let language: InterfaceLanguage = localStorage.getItem(LANGUAGE_KEY) === 'en' ? 'en' : 'ru';
let t = TEXTS[language];
let isStopRequested = false;
let searchNumber = 0;

const main = document.getElementById('main') as HTMLElement;
const getInput = (id: string) => document.getElementById(id) as HTMLInputElement;
const escape = (text: string) =>
  text.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char] ?? char);
const formatTitle = ({ name, year }: TitleMatch) => (year ? `${name}, ${year}` : name);
const splitList = (text: string) => text.split(',').map((item) => item.trim()).filter(Boolean);
const getActiveTab = () => (page.view === 'subtitles' ? 'settings' : page.view === 'video' ? 'catalog' : page.view);
const button = (action: string, text: string, kind = '') =>
  `<button type="button" data-action="${action}"${kind ? ` class="${kind}"` : ''}>${text}</button>`;
const NO_POSTER =
  '<span class="poster"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M8 4v16M16 4v16M3 8h5M3 12h18M3 16h5M16 8h5M16 16h5"/></svg></span>';
const poster = (imageUrl: string | null | undefined) =>
  imageUrl ? `<img class="poster" src="${escape(imageUrl)}" alt="" loading="lazy">` : NO_POSTER;

async function send<Result>(path: string, body: unknown = {}): Promise<Result> {
  const response = await fetch(`/api/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) {
    throw new Error(result.error);
  }

  return result as Result;
}

function renderPanel(content: string): string {
  const active = getActiveTab();
  const tabs = TABS.map(
    (id) =>
      `<button type="button" role="tab" class="tab" id="tab-${id}" data-action="tab" data-id="${id}" aria-selected="${id === active}" aria-controls="panel" tabindex="${id === active ? 0 : -1}">${t[id]}</button>`,
  ).join('');

  return `<div class="tabs" role="tablist" aria-label="${t.sections}">${tabs}</div>
    <section id="panel" role="tabpanel" aria-labelledby="tab-${active}">${content}</section>`;
}

function renderFolderForm(status: AppStatus, action: string): string {
  const folder = page.folder ?? status.folder ?? '';
  const language = page.language ?? (status.language === 'ru' ? 'ru' : 'en');
  const warnings = page.warnings.map((warning) => `<li><p>${describeWarning(warning)}</p></li>`).join('');

  return `<form data-form="folder">
    <label for="folder" class="first">${t.folder}</label>
    <div class="row folder-row">
      <input id="folder" value="${escape(folder)}" autocomplete="off" spellcheck="false"${page.folderError ? ' aria-invalid="true" aria-describedby="folder-error"' : ''}>
      ${button('pick-folder', t.pick)}
    </div>
    ${page.folderError ? `<p id="folder-error" class="error under" role="alert">${t.folderErrors[page.folderError]}</p>` : ''}
    <label for="language">${t.descriptionLanguage}</label>
    <select id="language">
      <option value="ru"${language === 'ru' ? ' selected' : ''}>Русский</option>
      <option value="en"${language === 'en' ? ' selected' : ''}>English</option>
    </select>
    ${warnings ? `<ul class="warnings" role="alert">${warnings}</ul>` : ''}
    <div class="actions"><button class="primary" id="save"${canSave(status) ? '' : ' disabled'}>${warnings ? t.continue : action}</button></div>
  </form>`;
}

function describeWarning(warning: SetupWarning): string {
  return warning.kind === 'space'
    ? t.space(warning.freeGb, warning.neededGb)
    : t.singleList;
}

function canSave(status: AppStatus): boolean {
  const language = status.language === 'ru' ? 'ru' : 'en';

  return (
    status.phase !== 'ready' ||
    (page.folder ?? status.folder) !== status.folder ||
    (page.language ?? language) !== language
  );
}

function renderBusy(text: string, progress: number | null = null): string {
  return `<h2 tabindex="-1">${text}${progress === null ? '' : `, ${progress}%`}</h2>
    <progress max="100"${progress === null ? '' : ` value="${progress}"`} aria-label="${text}"></progress>`;
}

function renderFailure({ failure, folder }: AppStatus): string {
  const retry = button('retry', t.retry, 'primary');

  switch (failure?.reason) {
    case 'download':
      return `<h2 tabindex="-1">${t.downloadFailed}</h2><p>${t.needsInternet}</p><div class="actions">${retry}</div>`;
    case 'folder':
      return `<h2 tabindex="-1">${t.folderUnavailable}</h2><p>${escape(folder ?? '')}</p>
        <div class="actions">${retry}${button('change-folder', t.changeFolder)}</div>`;
    default:
      return `<h2 tabindex="-1">${t.startFailed}</h2><p class="muted">${escape(failure?.details ?? '')}</p>
        <div class="actions">${retry}</div>`;
  }
}

function renderNotice({ notice, folder }: AppStatus): string {
  const change = button('to-settings', t.changeFolder);
  const path = escape(folder ?? '');

  switch (notice) {
    case 'folder':
      return `<div class="notice" role="status"><p class="error">${t.folderUnavailable}: ${path}</p>${change}</div>`;
    case 'empty':
      return `<div class="notice" role="status"><p>${t.noVideos}: ${path}</p>${change}</div>`;
    case 'database':
      return `<div class="notice" role="status"><p>${t.newWithoutDescriptions}</p></div>`;
    default:
      return '';
  }
}

function renderWatch(status: AppStatus): string {
  const { urls, isLocalOnly } = status;
  const links = urls.map((url) => `<a class="address" href="${url}" target="_blank">${url}</a>`).join('');

  return renderPanel(`
    ${renderNotice(status)}
    <div class="connect">
      ${isLocalOnly ? '' : `<img src="/api/qr?${encodeURIComponent(urls[0] ?? '')}" alt="${t.qrCode}" width="148" height="148">`}
      <div>
        ${links}
        ${isLocalOnly ? `<p>${t.localOnly}</p>` : ''}
        <h3>${t.signInData}</h3>
        <dl class="pairs"><dt>${t.login}</dt><dd>home</dd><dt>${t.password}</dt><dd>${t.notNeeded}</dd></dl>
      </div>
    </div>
    <div class="footer">${button('stop', t.stopServer, 'danger')}</div>`);
}

function renderSettings(status: AppStatus): string {
  const { hasAutostart, canAutostart, hasSubtitleAccount } = status;

  return renderPanel(`
    ${renderFolderForm(status, t.save)}
    <ul class="settings">
      <li><label for="autostart">${t.autostart}</label><input type="checkbox" id="autostart"${hasAutostart ? ' checked' : ''}${canAutostart ? '' : ' disabled'}></li>
      <li><span>${t.subtitles}${hasSubtitleAccount ? `<small>${t.connected}</small>` : ''}</span>${button('subtitles', hasSubtitleAccount ? t.changeAccount : t.connect)}</li>
    </ul>`);
}

function renderSubtitles(): string {
  return renderPanel(`
    <div class="back">${button('to-settings', t.back)}</div>
    <h2 tabindex="-1">${t.account} <a href="https://www.opensubtitles.com" target="_blank" rel="noreferrer">opensubtitles.com</a></h2>
    <form data-form="subtitles">
      <label for="login">${t.login}</label><input id="login" required autocomplete="off" value="${escape(page.login)}">
      <label for="password">${t.password}</label><input id="password" type="password" required autocomplete="off">
      ${page.formError ? `<p class="error under" role="alert">${t.formErrors[page.formError]}</p>` : ''}
      <div class="actions"><button class="primary">${t.connect}</button></div>
    </form>`);
}

function getTag({ kind, isMatched }: VideoEntry): string {
  if (!isMatched) {
    return t.unmatched;
  }

  return kind === 'movie' ? t.movie : t.series;
}

function renderCatalog(): string {
  const filters = [
    ['all', t.all, !page.isUnmatchedOnly],
    ['unmatched', t.unmatched, page.isUnmatchedOnly],
  ]
    .map(
      ([id, text, isActive]) =>
        `<button type="button" data-action="filter" data-id="${id}" aria-pressed="${isActive}">${text}</button>`,
    )
    .join('');

  return renderPanel(`<div class="tools">
      <input id="query" type="search" placeholder="${t.search}" aria-label="${t.search}" autocomplete="off" value="${escape(page.query)}">
      <div class="filter" role="group" aria-label="${t.filter}">${filters}</div>
    </div>
    <div id="list">${renderCatalogList()}</div>`);
}

function renderCatalogList(): string {
  const query = page.query.trim().toLowerCase();
  const items = (page.videos ?? [])
    .filter((video) => !(page.isUnmatchedOnly && video.isMatched) && video.title.toLowerCase().includes(query))
    .sort((a, b) => Number(b.isMatched) - Number(a.isMatched) || a.title.localeCompare(b.title, language, { numeric: true }))
    .map(
      (video) => `<li><button type="button" data-action="video" data-id="${escape(video.key)}">
        ${poster(video.imageUrl)}<span class="title">${escape(video.title)}</span>
        <span class="tag${video.isMatched ? '' : ' unmatched'}">${getTag(video)}</span>
      </button></li>`,
    );
  if (items.length === 0) {
    return page.videos ? `<p class="muted">${t.nothingFound}</p>` : '';
  }

  return `<ul class="catalog">${items.join('')}</ul>`;
}

function renderVideo(video: VideoDetails): string {
  const { kind, title, details, isMatched } = video;

  return renderPanel(`
    <div class="back">${button('catalog', t.back)}</div>
    <h2 tabindex="-1">${escape(title)}</h2>
    ${isMatched ? '' : `<p>${kind === 'movie' ? t.movieNotMatched : t.seriesNotMatched}</p>`}
    <div class="columns">
      <form data-form="video">
        <label for="title" class="first">${t.title}</label>
        <input id="title" required autocomplete="off" value="${escape(details.title)}">
        <label for="year">${t.year}</label>
        <input id="year" type="number" min="1870" max="2100" value="${details.year ?? ''}">
        <label for="genres">${t.genres}</label>
        <input id="genres" autocomplete="off" value="${escape(details.genres.join(', '))}">
        <label for="tags">${t.tags}</label>
        <input id="tags" autocomplete="off" value="${escape(details.tags.join(', '))}">
        <label for="overview">${t.overview}</label>
        <textarea id="overview" rows="6">${escape(details.overview)}</textarea>
        ${page.formError ? `<p class="error under" role="alert">${t.formErrors[page.formError]}</p>` : ''}
        <div class="actions"><button class="primary" id="save-video">${t.save}</button></div>
      </form>
      <div id="side">${renderSide(video)}</div>
    </div>`);
}

function renderSide({ kind, imageUrl, tmdbId }: VideoDetails): string {
  const { chosen, isSearchOpen, filmQuery } = page;
  if (!isSearchOpen) {
    const question = chosen || tmdbId ? `${kind === 'movie' ? t.wrongMovie : t.wrongSeries} ` : '';

    return `<div class="cover">${poster(chosen ? chosen.imageUrl : imageUrl)}</div>
      <p class="ask">${question}${button('open-search', t.findInDatabase, 'quiet')}</p>`;
  }

  return `<form data-form="search">
      <h3><label for="film-query">${t.databaseSearch}</label></h3>
      <div class="row"><input id="film-query" type="search" required autocomplete="off" value="${escape(filmQuery)}"><button class="primary">${t.find}</button></div>
    </form>
    <div id="results" role="status">${renderResults()}</div>
    ${button('close-search', t.cancel, 'quiet')}`;
}

function renderResults(): string {
  const { results } = page;
  if (results === 'loading') {
    return `<p class="muted">${t.search}</p>`;
  }
  if (results === 'failed') {
    return `<p class="error">${t.databaseUnavailable}</p>`;
  }
  if (results.length === 0) {
    return `<p>${t.nothingFound}</p>`;
  }

  const items = results.map(
    (item, index) =>
      `<li><button type="button" class="result" data-action="choose" data-id="${index}">${poster(item.imageUrl)}<span>${escape(formatTitle(item))}</span><span>${t.pick}</span></button></li>`,
  );

  return `<ul>${items.join('')}</ul>`;
}

function renderPage(): string {
  const { status, link, busy, view, video } = page;
  const startHint = `<p>${navigator.userAgent.includes('Windows') ? t.startHintWindows : t.startHint}</p>`;

  if (link === 'off') {
    return `<h2 tabindex="-1">${t.serverOff}</h2>${startHint}`;
  }
  if (link === 'lost') {
    return `<h2 tabindex="-1">${t.serverLost}</h2>${startHint}`;
  }
  if (!status) {
    return '';
  }
  if (busy) {
    return renderBusy(t.busy[busy]);
  }
  if (status.phase === 'failed' && view !== 'settings') {
    return renderFailure(status);
  }
  if (status.phase === 'setup' || status.phase === 'failed') {
    return renderFolderForm(status, t.start);
  }
  if (status.phase !== 'ready') {
    return renderBusy(t.busy[status.phase], status.progress);
  }

  switch (view) {
    case 'watch':
      return renderWatch(status);
    case 'settings':
      return renderSettings(status);
    case 'subtitles':
      return renderSubtitles();
    case 'catalog':
      return renderCatalog();
    case 'video':
      return video ? renderVideo(video) : renderCatalog();
  }
}

/** Redraws the page when its content changed, so that polling does not reset the fields. */
function render(focus?: string): void {
  const html = renderPage();
  if (html !== shown) {
    shown = html;
    main.innerHTML = html;
  }
  if (focus) {
    main.querySelector<HTMLElement>(focus)?.focus();
  }
}

function renderLanguages(): void {
  document.documentElement.lang = language;
  const group = document.getElementById('languages')!;
  group.setAttribute('aria-label', t.language);
  group.innerHTML = LANGUAGES.map(
    (id) => `<button type="button" data-language="${id}" aria-pressed="${id === language}">${id.toUpperCase()}</button>`,
  ).join('');
}

/** Changes the language of the page and keeps what is typed in the fields. */
function setLanguage(next: InterfaceLanguage): void {
  language = next;
  t = TEXTS[next];
  localStorage.setItem(LANGUAGE_KEY, next);
  renderLanguages();

  const fields = [...main.querySelectorAll<HTMLInputElement>('input[id], select[id], textarea[id]')];
  const typed = fields.map(({ id, value }) => [id, value] as const);
  render();
  for (const [id, value] of typed) {
    getInput(id).value = value;
  }
}

function open(view: View, changes: Partial<PageState> = {}): void {
  Object.assign(page, { folder: null, language: null, folderError: null, warnings: [], formError: null }, changes, { view });
  render(view === 'subtitles' || view === 'video' ? 'h2' : undefined);
  scrollTo(0, 0);
}

async function runBusy(busy: PageState['busy'], action: () => Promise<void>): Promise<void> {
  page.busy = busy;
  render('h2');
  try {
    await action();
  } finally {
    page.busy = null;
    await updateStatus();
  }
}

async function openCatalog(): Promise<void> {
  const isReturn = page.view === 'video';
  if (!isReturn) {
    open('catalog');
  }
  page.videos = (await (await fetch('/api/videos')).json()) as CatalogEntry[];
  if (isReturn) {
    open('catalog');
    scrollTo(0, page.catalogScroll);
  } else {
    render();
  }
}

async function openVideo(key: string): Promise<void> {
  const video = await send<VideoDetails>('details', { key }).catch(() => null);
  if (!video) {
    return openCatalog();
  }
  if (page.view === 'catalog') {
    page.catalogScroll = scrollY;
    open('video', { video, isSearchOpen: false, chosen: null });
  }
}

/** Redraws only the poster and search column, so that the typed fields stay as they are. */
function updateSide(focus?: string): void {
  if (page.video) {
    document.getElementById('side')!.innerHTML = renderSide(page.video);
    shown = renderPage();
    document.getElementById('side')!.querySelector<HTMLElement>(focus ?? '[data-action]')?.focus();
  }
}

function showResults(results: PageState['results']): void {
  page.results = results;
  document.getElementById('results')!.innerHTML = renderResults();
  shown = renderPage();
}

async function searchFilm(): Promise<void> {
  searchNumber += 1;
  const number = searchNumber;
  const { video, filmQuery } = page;
  showResults('loading');
  const results = await send<Candidate[]>('search', { key: video?.key, title: filmQuery }).catch(() => 'failed' as const);
  if (number === searchNumber && page.view === 'video' && page.isSearchOpen) {
    showResults(results);
  }
}

/** Fills the fields with the chosen film; the film the video already has brings its saved fields back. */
function chooseFilm(film: Candidate): void {
  const { video } = page;
  if (!video) {
    return;
  }

  const isCurrent = film.tmdbId === video.tmdbId;
  const details: Details = isCurrent
    ? video.details
    : { title: film.name, year: film.year, genres: [], tags: [], overview: film.overview ?? '' };
  Object.assign(page, { chosen: isCurrent ? null : film, isSearchOpen: false });
  getInput('title').value = details.title;
  getInput('year').value = String(details.year ?? '');
  getInput('genres').value = details.genres.join(', ');
  getInput('tags').value = details.tags.join(', ');
  getInput('overview').value = details.overview;
  updateSide();
}

function readDetails(): Details {
  return {
    title: getInput('title').value.trim(),
    year: Number(getInput('year').value) || null,
    genres: splitList(getInput('genres').value),
    tags: splitList(getInput('tags').value),
    overview: getInput('overview').value.trim(),
  };
}

function keepFolderDraft(): void {
  page.folder = getInput('folder').value;
  page.language = getInput('language').value;
}

const ACTIONS: Record<string, (id: string) => unknown> = {
  tab: (id) => {
    if (id === 'catalog') {
      void openCatalog();
    } else {
      open(id as View);
    }
    document.getElementById(`tab-${id}`)?.focus();
  },
  'to-settings': () => open('settings'),
  'change-folder': () => open('settings'),
  'pick-folder': async () => {
    const folder = await send<string | null>('pick-folder');
    if (folder) {
      keepFolderDraft();
      Object.assign(page, { folder, folderError: null, warnings: [] });
      render('#save');
    }
  },
  subtitles: () => open('subtitles', { login: '' }),
  catalog: openCatalog,
  video: openVideo,
  'open-search': () => {
    Object.assign(page, { isSearchOpen: true, filmQuery: getInput('title').value, results: 'loading' });
    updateSide('#film-query');

    return searchFilm();
  },
  'close-search': () => {
    page.isSearchOpen = false;
    updateSide();
  },
  choose: (id) => {
    const film = Array.isArray(page.results) ? page.results[Number(id)] : null;
    if (film) {
      chooseFilm(film);
    }
  },
  filter: (id) => {
    page.isUnmatchedOnly = id === 'unmatched';
    render(`[data-action=filter][data-id=${id}]`);
  },
  retry: async () => {
    await send('retry');
    await updateStatus();
  },
  stop: () => {
    isStopRequested = true;

    return runBusy('stopping', () => send('stop'));
  },
};

const FORMS: Record<string, () => unknown> = {
  folder: async () => {
    keepFolderDraft();
    const { error, warnings, isStarted } = await send<ConfigureResult>('configure', {
      folder: page.folder,
      language: page.language,
      isConfirmed: page.warnings.length > 0,
    });
    if (isStarted) {
      open('watch');
      await updateStatus();
    } else {
      Object.assign(page, { folderError: error, warnings });
      render(error ? '#folder' : '#save');
    }
  },
  subtitles: async () => {
    const login = getInput('login').value;
    const password = getInput('password').value;
    await runBusy('connecting', async () => {
      const account = { username: login, password };
      const result = await send<{ isConnected: boolean }>('subtitles', account).catch(() => null);
      if (result?.isConnected) {
        page.view = 'settings';
      } else {
        const formError = result ? 'account' : 'connection';
        Object.assign(page, { login, formError });
      }
    });
  },
  search: searchFilm,
  video: async () => {
    const { video, chosen } = page;
    const save = getInput('save-video');
    if (!video || save.disabled) {
      return;
    }

    save.disabled = true;
    const details = readDetails();
    try {
      await send('save', { key: video.key, chosen, details });
      await openCatalog();
    } catch {
      Object.assign(page, { video: { ...video, details }, formError: 'save' });
      shown = '';
      render('#save-video');
    }
  },
};

async function updateStatus(): Promise<void> {
  try {
    page.status = (await (await fetch('/api/status')).json()) as AppStatus;
    page.link = 'ok';
  } catch {
    page.link = isStopRequested ? 'off' : 'lost';
  }
  render();
}

async function poll(): Promise<void> {
  if (!page.busy) {
    await updateStatus();
  }
  if (page.link === 'ok' && page.status?.phase === 'ready') {
    isStopRequested = false;
  }
  setTimeout(() => void poll(), POLL_MS);
}

main.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-action]');
  if (target && !target.disabled) {
    void ACTIONS[target.dataset.action!]?.(target.dataset.id ?? '');
  }
});

main.addEventListener('submit', (event) => {
  event.preventDefault();
  void FORMS[(event.target as HTMLFormElement).dataset.form!]?.();
});

/** Typed text is already on the page; remembering it here keeps polling from redrawing the field. */
main.addEventListener('input', (event) => {
  const { id, value } = event.target as HTMLInputElement;
  if (id === 'query') {
    page.query = value;
    document.getElementById('list')!.innerHTML = renderCatalogList();
    shown = renderPage();
  }
  if (id === 'film-query') {
    page.filmQuery = value;
    shown = renderPage();
  }
  if ((id === 'folder' || id === 'language') && page.status) {
    keepFolderDraft();
    getInput('save').disabled = !canSave(page.status);
    shown = renderPage();
  }
});

/** A picture that did not load gives way to the placeholder; image errors do not bubble, hence the capture. */
main.addEventListener(
  'error',
  (event) => {
    const target = event.target as HTMLElement;
    if (target.matches('img.poster')) {
      target.outerHTML = NO_POSTER;
    }
  },
  true,
);

main.addEventListener('change', (event) => {
  const target = event.target as HTMLInputElement;
  if (target.id === 'autostart') {
    void send('autostart', { isEnabled: target.checked }).catch(() => {
      target.checked = !target.checked;
    });
  }
});

main.addEventListener('keydown', (event) => {
  const isTab = (event.target as HTMLElement).getAttribute('role') === 'tab';
  if (isTab && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    const index = TABS.findIndex((id) => id === getActiveTab()) + (event.key === 'ArrowRight' ? 1 : -1);
    ACTIONS.tab?.(TABS[(index + TABS.length) % TABS.length]!);
  }
});

document.getElementById('languages')!.addEventListener('click', (event) => {
  const next = (event.target as HTMLElement).dataset.language;
  if (next) {
    setLanguage(next as InterfaceLanguage);
    document.querySelector<HTMLElement>(`[data-language=${next}]`)?.focus();
  }
});

renderLanguages();
void poll();
