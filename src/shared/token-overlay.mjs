import { OPERATION } from "./token-operation.mjs";
import { TOKEN } from "./tokens.mjs";

/** One geometry source for the actual rotation mesh and its reserved information area.
 * @param {object} token Authorized token footprint, in grid units.
 * @param {number} spacing Current authoritative floor spacing, in grid units. */
export function tokenRingFrame(token, spacing) {
  return {
    x: token.x + token.size / 2,
    y: token.y + token.size / 2,
    height: token.floor * spacing + TOKEN.offset * 2,
    radius: (token.size + OPERATION.ringMargin) * (OPERATION.ringInnerRadius + OPERATION.ringWidth),
  };
}

/** An orthographically projected circle is an ellipse. The two projected radius vectors
 * give its exact axis-aligned extent, including diagonal camera azimuths; a footprint-center
 * offset or only the two endpoints would underestimate the bottom and hide the control.
 * Coordinates deliberately remain outside the viewport: the scene clips them, never flips/clamps them.
 * @param {object} center Circle center in normalized device coordinates.
 * @param {object} xEdge Center plus world-X radius, projected to normalized device coordinates.
 * @param {object} yEdge Center plus world-GridY radius, projected to normalized device coordinates.
 * @param {number} width Viewport CSS pixel width, independent of device pixel ratio.
 * @param {number} height Viewport CSS pixel height. */
export function projectedRingBounds(center, xEdge, yEdge, width, height) {
  const halfWidth = width / 2,
    halfHeight = height / 2; // Mathematical NDC -1..1 to CSS-pixel scale.
  const centerX = (center.x + 1) * halfWidth,
    centerY = (1 - center.y) * halfHeight; // Top-left CSS origin.
  const horizontalRadius = Math.hypot(xEdge.x - center.x, yEdge.x - center.x) * halfWidth; // Ellipse X extent, not its larger world radius.
  const verticalRadius = Math.hypot(xEdge.y - center.y, yEdge.y - center.y) * halfHeight; // Ellipse Y extent under tilt/rotation.
  return {
    centerX,
    centerY,
    left: centerX - horizontalRadius,
    right: centerX + horizontalRadius,
    top: centerY - verticalRadius,
    bottom: centerY + verticalRadius,
    visible: center.z >= -1 && center.z <= 1,
  };
}
