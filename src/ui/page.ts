import { version } from '../../package.json';
import type { AppStatus, CatalogEntry, ConfigureResult, VideoDetails, VideoEntry } from '../app.ts';
import type { FolderError, SetupWarning } from '../checks.ts';
import type { Skipped } from '../library/files.ts';
import type { Candidate, Details, TitleMatch } from '../state.ts';
import { type InterfaceLanguage, TEXTS, type Texts } from './texts.ts';

const POLL_MS = 1500;
const LANGUAGE_KEY = 'interface-language';
const LANGUAGES: InterfaceLanguage[] = ['ru', 'en'];
const TABS = ['watch', 'settings', 'catalog'] as const;

type View = 'watch' | 'skipped' | 'settings' | 'subtitles' | 'catalog' | 'video';

type Loaded<Item> = Item[] | 'loading' | 'failed';

type PageState = {
  view: View;
  status: AppStatus | null;
  link: 'ok' | 'off' | 'lost';
  busy: keyof Texts['busy'] | null;
  folder: string | null;
  folderError: FolderError | null;
  warnings: SetupWarning[];
  login: string;
  formError: keyof Texts['formErrors'] | null;
  skipped: Loaded<Skipped>;
  videos: Loaded<CatalogEntry>;
  query: string;
  isUnmatchedOnly: boolean;
  video: VideoDetails | null;
  original: Details | null;
  isSearchOpen: boolean;
  filmQuery: string;
  results: Loaded<Candidate>;
  chosen: Candidate | null;
  catalogScroll: number;
};

const page: PageState = {
  view: 'watch',
  status: null,
  link: 'ok',
  busy: null,
  folder: null,
  folderError: null,
  warnings: [],
  login: '',
  formError: null,
  skipped: 'loading',
  videos: 'loading',
  query: '',
  isUnmatchedOnly: false,
  video: null,
  original: null,
  isSearchOpen: false,
  filmQuery: '',
  results: [],
  chosen: null,
  catalogScroll: 0,
};

let shown = '';
let shownTabs = '';
let language: InterfaceLanguage = localStorage.getItem(LANGUAGE_KEY) === 'en' ? 'en' : 'ru';
let t = TEXTS[language];
let isStopRequested = false;
let searchNumber = 0;

const main = document.getElementById('main') as HTMLElement;
const tabs = document.getElementById('tabs') as HTMLElement;
const getInput = (id: string) => document.getElementById(id) as HTMLInputElement;
const escape = (text: string) =>
  text.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char] ?? char);
const formatTitle = ({ name, year }: TitleMatch) => (year ? `${name}, ${year}` : name);
const splitList = (text: string) => text.split(',').map((item) => item.trim()).filter(Boolean);
const button = (action: string, text: string, kind = '') =>
  `<button type="button" data-action="${action}"${kind ? ` class="${kind}"` : ''}>${text}</button>`;
const formMessage = (id: string, content: string, kind = '') =>
  `<div class="message${kind && ` ${kind}`}" id="${id}" role="alert">${content}</div>`;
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

async function load<Item>(path: string): Promise<Loaded<Item>> {
  try {
    const response = await fetch(`/api/${path}`);

    return response.ok ? ((await response.json()) as Item[]) : 'failed';
  } catch {
    return 'failed';
  }
}

function getActiveTab(): (typeof TABS)[number] {
  switch (page.view) {
    case 'skipped':
      return 'watch';
    case 'subtitles':
      return 'settings';
    case 'video':
      return 'catalog';
    default:
      return page.view;
  }
}

function renderTabs(): string {
  const { status, link, busy } = page;
  if (link !== 'ok' || busy || status?.phase !== 'ready') {
    return '';
  }

  const active = getActiveTab();
  const items = TABS.map(
    (id) =>
      `<button type="button" role="tab" id="tab-${id}" data-action="tab" data-id="${id}" aria-selected="${id === active}" aria-controls="panel" tabindex="${id === active ? 0 : -1}">${t[id]}</button>`,
  ).join('');

  return `<div class="tabs" role="tablist" aria-label="${t.sections}">${items}</div>`;
}

function renderPanel(content: string): string {
  return `<section id="panel" role="tabpanel" aria-labelledby="tab-${getActiveTab()}">${content}</section>`;
}

function renderFolderForm(status: AppStatus, action: string): string {
  const { folderError, formError, warnings } = page;
  const folder = page.folder ?? status.folder ?? '';
  const error = folderError ? t.folderErrors[folderError] : formError ? t.formErrors[formError] : null;
  const message = error
    ? formMessage('folder-message', error, 'error')
    : warnings.length > 0
      ? formMessage('folder-message', warnings.map((warning) => `<p>${describeWarning(warning)}</p>`).join(''))
      : '';

  return `<form data-form="folder">
    <label for="folder" class="first">${t.folder}</label>
    <div class="row folder-row">
      <input id="folder" value="${escape(folder)}" autocomplete="off" spellcheck="false"${folderError ? ' aria-invalid="true"' : ''}${message ? ' aria-describedby="folder-message"' : ''}>
      ${status.canPickFolder ? button('pick-folder', t.pick) : ''}
    </div>
    <div class="actions"><button class="primary" id="save"${canSave(status) ? '' : ' disabled'}>${warnings.length > 0 ? t.continue : action}</button>${message}</div>
  </form>`;
}

function describeWarning(warning: SetupWarning): string {
  return warning.kind === 'space'
    ? t.space(warning.freeGb, warning.neededGb)
    : t.singleList;
}

function canSave(status: AppStatus): boolean {
  return status.phase !== 'ready' || (page.folder ?? status.folder) !== status.folder;
}

function renderBusy(text: string, progress: number | null = null): string {
  return `<h2 tabindex="-1">${text}${progress === null ? '' : `, ${progress}%`}</h2>
    <progress max="100"${progress === null ? '' : ` value="${progress}"`} aria-label="${text}"></progress>`;
}

function renderFailure({ failure, folder }: AppStatus): string {
  const retry = button('retry', t.retry, 'primary');
  const details = failure?.details ? `<p class="muted">${escape(failure.details)}</p>` : '';

  switch (failure?.reason) {
    case 'download':
      return `<h2 tabindex="-1">${t.downloadFailed}</h2><p>${t.needsInternet}</p>${details}<div class="actions">${retry}</div>`;
    case 'folder':
      return `<h2 tabindex="-1">${t.folderUnavailable}</h2><p>${escape(folder ?? '')}</p>${details}
        <div class="actions">${retry}${button('change-folder', t.changeFolder)}</div>`;
    default:
      return `<h2 tabindex="-1">${t.startFailed}</h2>${details}<div class="actions">${retry}</div>`;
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
    case 'sync':
      return `<div class="notice" role="status"><p class="error">${t.syncFailed}</p></div>`;
    default:
      return '';
  }
}

/** Puts the notice last: when it appears, nothing else moves. */
function renderWatch(status: AppStatus): string {
  const { isLocalOnly, skipped } = status;
  const url = status.urls[0] ?? '';

  return renderPanel(`
    <div class="connect">
      ${isLocalOnly ? `<div class="qr no-network">${t.localOnly}</div>` : `<img class="qr" src="/api/qr?${encodeURIComponent(url)}" alt="${t.qrCode}" width="176" height="176">`}
      <div>
        <a class="address" href="${url}" target="_blank">${url}</a>
        <div>
          <h3>${t.signInData}</h3>
          <dl class="pairs"><dt>${t.login}</dt><dd>home</dd><dt>${t.password}</dt><dd>${t.notNeeded}</dd></dl>
        </div>
      </div>
    </div>
    <div class="footer">${button('stop', t.stopServer, 'danger')}${skipped > 0 ? button('skipped', t.skipped(skipped), 'quiet') : ''}</div>
    ${renderNotice(status)}`);
}

function renderSkipped(): string {
  const { skipped } = page;
  let list = '';
  if (skipped === 'failed') {
    list = `<p class="error" role="alert">${t.formErrors.request}</p>`;
  } else if (skipped !== 'loading') {
    const items = skipped.map(
      ({ path, reason }) => `<li><p>${escape(path)}</p><p class="muted">${t.skipReasons[reason]}</p></li>`,
    );
    list = `<ul class="skipped">${items.join('')}</ul>`;
  }

  return renderPanel(`
    <div class="back">${button('to-watch', t.back)}</div>
    <h2 tabindex="-1">${t.skippedTitle}</h2>
    ${list}`);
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

function renderFormError(): string {
  return page.formError ? formMessage('form-message', t.formErrors[page.formError], 'error') : '';
}

function renderSubtitles(): string {
  return renderPanel(`
    <div class="back">${button('to-settings', t.back)}</div>
    <h2 tabindex="-1">${t.account} <a href="https://www.opensubtitles.com" target="_blank" rel="noreferrer">opensubtitles.com</a></h2>
    <form data-form="subtitles">
      <label for="login" class="first">${t.login}</label><input id="login" required autocomplete="off" value="${escape(page.login)}">
      <label for="password">${t.password}</label><input id="password" type="password" required autocomplete="off">
      <div class="actions"><button class="primary">${t.connect}</button>${renderFormError()}</div>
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
  const { videos } = page;
  if (videos === 'loading') {
    return '';
  }
  if (videos === 'failed') {
    return `<p class="error" role="alert">${t.formErrors.request}</p>`;
  }

  const query = page.query.trim().toLowerCase();
  const items = videos
    .filter((video) => !(page.isUnmatchedOnly && video.isMatched) && video.title.toLowerCase().includes(query))
    .sort((a, b) => Number(b.isMatched) - Number(a.isMatched) || a.title.localeCompare(b.title, language, { numeric: true }))
    .map(
      (video) => `<li><button type="button" data-action="video" data-id="${escape(video.key)}">
        ${poster(video.imageUrl)}<span class="title">${escape(video.title)}</span>
        <span class="tag${video.isMatched ? '' : ' unmatched'}">${getTag(video)}</span>
      </button></li>`,
    );
  if (items.length === 0) {
    return `<p class="muted">${t.nothingFound}</p>`;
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
        <div class="actions"><button class="primary" id="save-video">${t.save}</button>${renderFormError()}</div>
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
    <div class="links">${button('close-search', t.cancel, 'quiet')}${tmdbId ? button('remove-match', t.removeMatch, 'quiet') : ''}</div>`;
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
      `<li><button type="button" class="result" data-action="choose" data-id="${index}">${poster(item.imageUrl)}<span class="title">${escape(formatTitle(item))}</span><span class="pick">${t.pick}</span></button></li>`,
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
    case 'skipped':
      return renderSkipped();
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

/** Updates the page only if it changed, to keep the typed text. */
function render(focus?: string): void {
  const tabsHtml = renderTabs();
  if (tabsHtml !== shownTabs) {
    shownTabs = tabsHtml;
    tabs.innerHTML = tabsHtml;
  }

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
  document.title = t.pageTitle;
  const group = document.getElementById('languages')!;
  group.setAttribute('aria-label', t.language);
  group.innerHTML = LANGUAGES.map(
    (id) => `<button type="button" data-language="${id}" aria-pressed="${id === language}">${id.toUpperCase()}</button>`,
  ).join('');
}

function setLanguage(next: InterfaceLanguage): void {
  language = next;
  t = TEXTS[next];
  localStorage.setItem(LANGUAGE_KEY, next);
  renderLanguages();

  const fields = [...main.querySelectorAll<HTMLInputElement>('input[id], textarea[id]')];
  const typed = fields.map(({ id, value }) => [id, value] as const);
  render();
  for (const [id, value] of typed) {
    getInput(id).value = value;
  }
}

function open(view: View, changes: Partial<PageState> = {}): void {
  Object.assign(page, { folder: null, folderError: null, warnings: [], formError: null }, changes, { view });
  render(view === 'subtitles' || view === 'video' || view === 'skipped' ? 'h2' : undefined);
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
  page.videos = await load<CatalogEntry>('videos');
  if (isReturn) {
    open('catalog');
    scrollTo(0, page.catalogScroll);
  } else {
    render();
  }
}

async function openSkipped(): Promise<void> {
  open('skipped', { skipped: 'loading' });
  page.skipped = await load<Skipped>('skipped');
  render();
}

async function openVideo(key: string): Promise<void> {
  const video = await send<VideoDetails>('details', { key }).catch(() => null);
  if (!video) {
    return openCatalog();
  }
  if (page.view === 'catalog') {
    page.catalogScroll = scrollY;
    open('video', { video, isSearchOpen: false, chosen: null });
    page.original = readDetails();
  }
}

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
  page.original = readDetails();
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

/** Leaves out untouched fields: they may be empty until a scan ends. */
function getChangedDetails(details: Details): Partial<Details> {
  const { original } = page;

  return Object.fromEntries(
    Object.entries(details).filter(
      ([field, value]) => JSON.stringify(value) !== JSON.stringify(original?.[field as keyof Details]),
    ),
  );
}

async function saveVideo(isMatchRemoved: boolean): Promise<void> {
  const { video } = page;
  const save = getInput('save-video');
  if (!video || save.disabled) {
    return;
  }

  save.disabled = true;
  const chosen = isMatchRemoved ? null : page.chosen;
  const details = readDetails();
  try {
    const changes = isMatchRemoved ? details : getChangedDetails(details);
    await send('save', { key: video.key, chosen, isMatchRemoved, details: changes });
    await openCatalog();
  } catch {
    Object.assign(page, { video: { ...video, details }, formError: 'save' });
    shown = '';
    render('#save-video');
  }
}

function showRequestError(): void {
  if (document.getElementById('folder')) {
    Object.assign(page, { formError: 'request', folderError: null, warnings: [] });
    render();
  }
}

function keepFolderDraft(): void {
  page.folder = getInput('folder').value;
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
  'to-watch': () => open('watch'),
  'to-settings': () => open('settings'),
  skipped: openSkipped,
  'change-folder': () => open('settings'),
  'pick-folder': async () => {
    try {
      const folder = await send<string | null>('pick-folder');
      if (folder) {
        Object.assign(page, { folder, folderError: null, formError: null, warnings: [] });
        render('#save');
      }
    } catch {
      showRequestError();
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
  'remove-match': () => saveVideo(true),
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
    await send('retry').catch(() => undefined);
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
    const result = await send<ConfigureResult>('configure', {
      folder: page.folder,
      language,
      isConfirmed: page.warnings.length > 0,
    }).catch(() => null);
    if (!result) {
      showRequestError();
    } else if (result.isStarted) {
      open('watch');
      await updateStatus();
    } else {
      const { error, warnings } = result;
      Object.assign(page, { folderError: error, formError: null, warnings });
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
  video: () => saveVideo(false),
};

async function updateStatus(): Promise<void> {
  try {
    page.status = (await (await fetch('/api/status')).json()) as AppStatus;
    page.link = 'ok';
    if (page.status.version !== version) {
      location.reload();
    }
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

document.body.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-action]');
  if (target && !target.disabled) {
    void ACTIONS[target.dataset.action!]?.(target.dataset.id ?? '');
  }
});

main.addEventListener('submit', (event) => {
  event.preventDefault();
  void FORMS[(event.target as HTMLFormElement).dataset.form!]?.();
});

/** Saves the typed text, so that polling does not erase it. */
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
  if (id === 'folder' && page.status) {
    keepFolderDraft();
    getInput('save').disabled = !canSave(page.status);
    shown = renderPage();
  }
});

/** Replaces broken images. Image errors do not bubble. */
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

tabs.addEventListener('keydown', (event) => {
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
