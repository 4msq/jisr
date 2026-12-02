export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface NormalizedPoint {
  u: number;
  v: number;
  inside: boolean;
}

export interface PhysicalPoint {
  x: number;
  y: number;
}

export function clamp01(val: number): number {
  if (Number.isNaN(val)) return 0;
  return Math.max(0, Math.min(1, val));
}

/**
 * Given a `<video>` element's bounding box (`elementRect`), its intrinsic stream
 * dimensions (`videoWidth`, `videoHeight`) with `object-fit: contain` (letterboxing),
 * plus optional local zoom and pan (in CSS px applied around the element center),
 * converts pointer coordinates `(clientX, clientY)` into normalized `(u, v)` in [0, 1].
 */
export function touchToNormalized(
  clientX: number,
  clientY: number,
  elementRect: RectLike,
  videoWidth: number,
  videoHeight: number,
  zoom = 1,
  panX = 0,
  panY = 0
): NormalizedPoint {
  if (elementRect.width <= 0 || elementRect.height <= 0 || videoWidth <= 0 || videoHeight <= 0) {
    return { u: 0.5, v: 0.5, inside: false };
  }

  // Undo transform: translate(panX, panY) scale(zoom) around center
  const cx = elementRect.left + elementRect.width / 2;
  const cy = elementRect.top + elementRect.height / 2;
  const unzoomedX = (clientX - cx - panX) / zoom + cx;
  const unzoomedY = (clientY - cy - panY) / zoom + cy;

  // Compute object-fit: contain rendered content rect inside elementRect
  const elemAspect = elementRect.width / elementRect.height;
  const videoAspect = videoWidth / videoHeight;

  let contentWidth: number;
  let contentHeight: number;
  let contentLeft: number;
  let contentTop: number;

  if (videoAspect > elemAspect) {
    // Letterboxed top/bottom
    contentWidth = elementRect.width;
    contentHeight = elementRect.width / videoAspect;
    contentLeft = elementRect.left;
    contentTop = elementRect.top + (elementRect.height - contentHeight) / 2;
  } else {
    // Pillarboxed left/right
    contentHeight = elementRect.height;
    contentWidth = elementRect.height * videoAspect;
    contentTop = elementRect.top;
    contentLeft = elementRect.left + (elementRect.width - contentWidth) / 2;
  }

  const rawU = (unzoomedX - contentLeft) / contentWidth;
  const rawV = (unzoomedY - contentTop) / contentHeight;
  const inside = rawU >= 0 && rawU <= 1 && rawV >= 0 && rawV <= 1;

  return {
    u: clamp01(rawU),
    v: clamp01(rawV),
    inside,
  };
}

/**
 * Maps normalized (u, v) in [0, 1] to physical desktop coordinates for a target monitor.
 * Handles negative monitor left/top coordinates, portrait monitors, and DPI scaling
 * because `monitorRect` is already in physical desktop pixels matching `InputHelper`.
 */
export function normalizedToPhysical(u: number, v: number, monitorRect: RectLike): PhysicalPoint {
  const cu = clamp01(u);
  const cv = clamp01(v);
  const x = Math.round(monitorRect.left + cu * Math.max(0, monitorRect.width - 1));
  const y = Math.round(monitorRect.top + cv * Math.max(0, monitorRect.height - 1));
  return { x, y };
}
