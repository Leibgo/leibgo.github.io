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
