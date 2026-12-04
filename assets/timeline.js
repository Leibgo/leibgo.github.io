const timeline = document.querySelector('#life-timeline');
const nodes = [...timeline.querySelectorAll('.timeline-node')];
const controls = timeline.querySelector('.timeline-controls');
const previous = timeline.querySelector('[data-timeline-prev]');
const next = timeline.querySelector('[data-timeline-next]');
const play = timeline.querySelector('[data-timeline-play]');
const count = timeline.querySelector('.timeline-count');
const wires = [...timeline.querySelectorAll('.timeline-wires > path')];
const detailYear = timeline.querySelector('.timeline-detail time');
const detailEvent = timeline.querySelector('.timeline-detail span');
const last = nodes.length - 1;
let active = 0;
let timer;

function select(index) {
  active = Math.max(0, Math.min(index, last));
  nodes.forEach((node, position) => {
    if (position === active) node.setAttribute('aria-current', 'step');
    else node.removeAttribute('aria-current');
  });
  wires.forEach((wire, position) => {
    wire.classList.toggle('is-past', position < active - 1);
    wire.classList.toggle('is-active', active === 0 ? position === 0 : position === active - 1);
  });
  const year = nodes[active].querySelector('time');
  detailYear.dateTime = year.dateTime;
  detailYear.textContent = year.textContent;
  detailEvent.textContent = nodes[active].querySelector('.timeline-event').textContent;
  previous.disabled = active === 0;
  next.disabled = active === last;
  count.textContent = `${active + 1} / ${nodes.length}`;
}

function pause() {
  clearInterval(timer);
  timer = undefined;
  play.textContent = '播放';
}

nodes.forEach((node, index) => {
  node.addEventListener('click', () => {
    pause();
    select(index);
  });
  node.addEventListener('keydown', event => {
    const offsets = {ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1};
    const delta = offsets[event.key];
    if (!delta) return;
    event.preventDefault();
    pause();
    select(index + delta);
    nodes[active].focus();
  });
});

previous.addEventListener('click', () => {
  pause();
  select(active - 1);
});
next.addEventListener('click', () => {
  pause();
  select(active + 1);
});
play.addEventListener('click', () => {
  if (timer !== undefined) {
    pause();
    return;
  }
  if (active === last) select(0);
  play.textContent = '暂停';
  timer = setInterval(() => {
    select(active + 1);
    if (active === last) pause();
  }, 1600);
});

select(0);
controls.hidden = false;
