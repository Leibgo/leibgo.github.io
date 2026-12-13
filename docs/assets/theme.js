const toggle = document.querySelector('#theme-toggle');
const system = matchMedia('(prefers-color-scheme: dark)');
const getStored = () => {
  try { return localStorage.getItem('site-theme'); }
  catch { return null; }
};
function update(mode) {
  document.documentElement.dataset.theme = mode;
  const dark = mode === 'dark';
  toggle.textContent = dark ? '☀' : '☾';
  toggle.setAttribute('aria-label', dark ? '切换到浅色模式' : '切换到深色模式');
  toggle.title = toggle.getAttribute('aria-label');
}
update(getStored() || (system.matches ? 'dark' : 'light'));
toggle.hidden = false;
toggle.addEventListener('click', () => {
  const mode = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem('site-theme', mode); } catch {}
  update(mode);
});
system.addEventListener('change', ({matches}) => {
  if (!getStored()) update(matches ? 'dark' : 'light');
});

const header = document.querySelector('.site-header');
const menuButton = document.querySelector('#nav-toggle');
const nav = document.querySelector('#site-nav');
const mobile = matchMedia('(max-width: 760px)');

function setMenu(open) {
  header.dataset.menu = open ? 'open' : 'closed';
  menuButton.setAttribute('aria-expanded', String(open));
  menuButton.setAttribute('aria-label', open ? '收起导航' : '展开导航');
  menuButton.firstElementChild.textContent = open ? '×' : '☰';
}

setMenu(false);
menuButton.hidden = false;
menuButton.addEventListener('click', () => {
  const open = header.dataset.menu !== 'open';
  setMenu(open);
  if (open) nav.querySelector('a')?.focus();
});
header.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !mobile.matches || header.dataset.menu !== 'open') return;
  event.preventDefault();
  setMenu(false);
  menuButton.focus();
});
document.addEventListener('pointerdown', event => {
  if (!header.contains(event.target)) setMenu(false);
});
mobile.addEventListener('change', () => setMenu(false));

// The hero thesis folds down to its two key words; widths are measured once.
const heroSentence = document.querySelector('.hero-sentence');
if (heroSentence && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
  const fades = [...heroSentence.querySelectorAll('.hero-fade')];
  const measure = () => {
    heroSentence.classList.remove('fold-ready');
    for (const fade of fades) fade.style.setProperty('--fold-width', `${Math.ceil(fade.getBoundingClientRect().width)}px`);
    heroSentence.classList.add('fold-ready');
  };
  requestAnimationFrame(measure);
  addEventListener('resize', measure);
}

const postHead = document.querySelector('.post-head');
if (postHead) {
  new IntersectionObserver(([entry]) => {
    header.toggleAttribute('data-reading', !entry.isIntersecting && entry.boundingClientRect.top < 0);
  }).observe(postHead);
}
