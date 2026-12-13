const dialog = document.createElement('div');
dialog.className = 'lightbox';
dialog.hidden = true;
dialog.setAttribute('role', 'dialog');
dialog.setAttribute('aria-modal', 'true');
dialog.setAttribute('aria-label', '图片预览');
dialog.innerHTML = '<button class="lightbox-close" type="button" aria-label="关闭预览">✕</button><div class="lightbox-stage"><img class="lightbox-image" alt=""></div><div class="lightbox-bar"><p class="lightbox-caption"></p><p class="lightbox-hint">点击图片切换原图 · Esc 关闭</p></div>';
document.body.append(dialog);

const image = dialog.querySelector('.lightbox-image');
const caption = dialog.querySelector('.lightbox-caption');
const closeButton = dialog.querySelector('.lightbox-close');
let opener = null;

function open(link) {
  const thumb = link.querySelector('img');
  image.src = link.href;
  image.alt = thumb?.alt ?? '';
  caption.textContent = link.closest('figure')?.querySelector('figcaption')?.textContent ?? '';
  caption.hidden = !caption.textContent;
  dialog.classList.remove('is-actual');
  dialog.hidden = false;
  document.documentElement.classList.add('lightbox-open');
  opener = link;
  closeButton.focus({ preventScroll: true });
}

function close() {
  if (dialog.hidden) return;
  dialog.hidden = true;
  dialog.classList.remove('is-actual');
  image.removeAttribute('src');
  document.documentElement.classList.remove('lightbox-open');
  opener?.focus({ preventScroll: true });
  opener = null;
}

document.addEventListener('click', event => {
  const link = event.target.closest('a.zoom');
  if (link) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    open(link);
    return;
  }
  if (dialog.hidden) return;
  if (event.target === image) {
    dialog.classList.toggle('is-actual');
    return;
  }
  close();
});

document.addEventListener('keydown', event => {
  if (dialog.hidden) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    close();
    return;
  }
  if (event.key === 'Tab') {
    event.preventDefault();
    closeButton.focus();
  }
});
