/** 主面板与浮窗共用。浮窗将此函数内联到页面，不能引用外部变量。 */
export function createFrameBuffer(
  front: HTMLImageElement,
  back: HTMLImageElement,
  frameUrl: (seq: number) => string,
  onShown: () => void,
) {
  let shown = 0;
  let latest = 0;
  let busy = false;
  let generation = 0;

  async function load(seq: number) {
    if (seq <= latest) return;
    latest = seq;
    if (busy) return;
    busy = true;
    const current = generation;
    try {
      // 同一时刻只有一个解码任务。积压时跳过中间帧，避免覆盖正在显示的图。
      while (current === generation) {
        const target = latest;
        back.src = frameUrl(target);
        try {
          await back.decode();
        } catch {
          if (current !== generation) return;
          if (target !== latest) continue;
          latest = shown;
          return;
        }
        if (current !== generation) return;
        back.classList.add('visible');
        front.classList.remove('visible');
        [front, back] = [back, front];
        shown = target;
        onShown();
        if (target === latest) return;
      }
    } finally {
      if (current === generation) busy = false;
    }
  }

  return {
    load,
    get image() { return front; },
    get ready() { return shown > 0; },
    reset() {
      generation++;
      latest = shown = 0;
      busy = false;
      front.classList.remove('visible');
      front.removeAttribute('src');
      back.removeAttribute('src');
    },
  };
}
