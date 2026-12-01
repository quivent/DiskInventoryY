export function bindTerrainNavigation(canvas, {enabled, orbit, zoom, hover, activate, interrupt}) {
  const pointers = new Map();
  let press = null;
  let hoverFrame = 0;

  function hideHover() {
    cancelAnimationFrame(hoverFrame);
    hover(null);
  }

  canvas.addEventListener('pointerdown', event => {
    if (!enabled() || event.button !== 0) return;
    hideHover();
    interrupt();
    canvas.setPointerCapture(event.pointerId);
    canvas.focus({preventScroll: true});
    const position = [event.clientX, event.clientY];
    pointers.set(event.pointerId, position);
    press = pointers.size === 1 ? {position, moved: false, id: event.pointerId} : null;
    canvas.style.cursor = 'grabbing';
  });

  canvas.addEventListener('pointermove', event => {
    if (!enabled()) return;
    const previous = pointers.get(event.pointerId);
    if (!previous) {
      if (!pointers.size && !event.buttons && event.pointerType !== 'touch') {
        cancelAnimationFrame(hoverFrame);
        hoverFrame = requestAnimationFrame(() => hover(event));
      }
      return;
    }
    const position = [event.clientX, event.clientY];
    const [dx, dy] = position.map((value, axis) => value - previous[axis]);
    let pinchRatio = 1;
    if (pointers.size === 2) {
      const other = [...pointers].find(([id]) => id !== event.pointerId)[1];
      const oldDistance = Math.hypot(previous[0] - other[0], previous[1] - other[1]);
      const newDistance = Math.hypot(position[0] - other[0], position[1] - other[1]);
      if (oldDistance > 0 && newDistance > 0) pinchRatio = oldDistance / newDistance;
    }
    pointers.set(event.pointerId, position);
    if (press && !press.moved) {
      const [x, y] = press.position;
      press.moved = Math.hypot(position[0] - x, position[1] - y) >= 5;
      if (!press.moved) return;
      orbit((position[0] - x) * 0.008, (position[1] - y) * 0.008);
    } else if (pointers.size === 1) {
      orbit(dx * 0.008, dy * 0.008);
    } else if (pointers.size === 2) {
      zoom(pinchRatio);
    }
  });

  function release(event) {
    if (!pointers.delete(event.pointerId)) return;
    if (!pointers.size) canvas.style.cursor = 'grab';
    if (event.type === 'pointerup' && press?.id === event.pointerId && !press.moved) {
      const [x, y] = press.position;
      if (Math.hypot(event.clientX - x, event.clientY - y) < 5) activate(event);
    }
    press = null;
  }

  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    canvas.addEventListener(type, release);
  }
  canvas.addEventListener('pointerleave', hideHover);
  canvas.addEventListener('wheel', event => {
    if (!enabled()) return;
    event.preventDefault();
    hideHover();
    interrupt();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
    const distance = Math.max(-240, Math.min(240, event.deltaY * unit));
    zoom(Math.exp(distance * 0.0025));
  }, {passive: false});

  const keyboard = {
    ArrowLeft: () => orbit(0.12, 0),
    ArrowRight: () => orbit(-0.12, 0),
    ArrowUp: () => orbit(0, 0.1),
    ArrowDown: () => orbit(0, -0.1),
    '+': () => zoom(0.9),
    '=': () => zoom(0.9),
    '-': () => zoom(1.1),
    '−': () => zoom(1.1),
  };
  canvas.addEventListener('keydown', event => {
    if (!enabled() || event.ctrlKey || event.metaKey || event.altKey || !Object.hasOwn(keyboard, event.key)) return;
    event.preventDefault();
    hideHover();
    interrupt();
    keyboard[event.key]();
  });
}
