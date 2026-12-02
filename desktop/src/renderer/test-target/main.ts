const btn = document.getElementById('targetBtn')!;
const input = document.getElementById('targetInput') as HTMLInputElement;
const log = document.getElementById('log')!;
const bridge = (window as unknown as { jisrDesktop?: { reportTestTargetEvent: (d: unknown) => void } }).jisrDesktop;

function reportLayout() {
  const b = btn.getBoundingClientRect();
  const inp = input.getBoundingClientRect();
  const winX = window.screenX;
  const winY = window.screenY;
  const dpr = window.devicePixelRatio || 1;
  bridge?.reportTestTargetEvent({
    type: 'ready',
    dpr,
    screenX: winX,
    screenY: winY,
    buttonCenter: {
      x: Math.round((winX + b.left + b.width / 2) * dpr),
      y: Math.round((winY + b.top + b.height / 2) * dpr),
    },
    inputCenter: {
      x: Math.round((winX + inp.left + inp.width / 2) * dpr),
      y: Math.round((winY + inp.top + inp.height / 2) * dpr),
    },
  });
}

btn.addEventListener('click', (e) => {
  const info = {
    type: 'click',
    screenX: e.screenX,
    screenY: e.screenY,
    clientX: e.clientX,
    clientY: e.clientY,
  };
  log.textContent = JSON.stringify(info);
  bridge?.reportTestTargetEvent(info);
});

input.addEventListener('input', () => {
  const info = { type: 'input', value: input.value };
  log.textContent = JSON.stringify(info);
  bridge?.reportTestTargetEvent(info);
});

setTimeout(reportLayout, 400);
