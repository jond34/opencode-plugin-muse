import type { TranscriptRender } from "./transcript.js";

/**
 * What a failed audit check means: the render's own accounting disagrees with
 * the bytes it emitted, or two fields that must move together did not.
 *
 * This is arithmetic, not truth. It cannot tell whether the text says what the
 * prompt said, whether a marker is legible, or whether the model saw the loss;
 * it can only tell whether the record of the loss adds up.
 */
export interface AuditResult {
  readonly ok: boolean;
  readonly failures: string[];
}

/**
 * Check a finished render against the identities it is supposed to satisfy.
 *
 * Every check is a comparison between fields of the same render, so a caller
 * cannot pass by supplying an expected value: a wrong counter fails here even
 * when the text is right, and right counters cannot excuse an unmarked loss.
 * Checks run in a fixed order and all failures are collected; the first one is
 * the most structural, so a caller that logs only the first still logs the
 * cause rather than a symptom.
 *
 * `truncated` is checked against loss (`omittedBodyChars`, `turnsOmitted`,
 * `blocksDropped`), not against markers: a loss that fit no room for a marker
 * is still a loss, and a marker emitted for nothing is not. A dropped
 * text-bearing block counts even when its source body was empty; its wire text
 * is gone and `charsOmitted` already counts it. The renderer defines the field the same
 * way, so this check is an independent recomputation from the other counters
 * rather than a restatement of the renderer's own test.
 */
export function audit(render: TranscriptRender): AuditResult {
  const failures: string[] = [];

  // A counter is a count. A negative, fractional, NaN or infinite value is not
  // a number the renderer can have produced, and every later check would
  // compare against a value that is not a count.
  const counters: Array<[string, number]> = [
    ["renderedChars", render.renderedChars],
    ["inputChars", render.inputChars],
    ["keptChars", render.keptChars],
    ["markerChars", render.markerChars],
    ["framingChars", render.framingChars],
    ["omittedBodyChars", render.omittedBodyChars],
    ["charsOmitted", render.charsOmitted],
    ["markers", render.markers],
    ["blockMarkers", render.blockMarkers],
    ["gapMarkers", render.gapMarkers],
    ["turnsOmitted", render.turnsOmitted],
    ["blocksDropped", render.blocksDropped],
    ["headerRewrites", render.headerRewrites],
    ["toolBlocks", render.toolBlocks],
  ];
  for (const [field, value] of counters) {
    if (!Number.isInteger(value) || value < 0) {
      failures.push(`${field} ${value} is not a non-negative integer`);
    }
  }

  if (render.renderedChars !== render.text.length) {
    failures.push(
      `renderedChars ${render.renderedChars} !== text.length ${render.text.length}`,
    );
  }

  const accounted = render.keptChars + render.markerChars + render.framingChars;
  if (render.renderedChars !== accounted) {
    failures.push(
      `renderedChars ${render.renderedChars} !== keptChars + markerChars + framingChars ${accounted}`,
    );
  }

  if (render.inputChars !== render.keptChars + render.omittedBodyChars) {
    failures.push(
      `inputChars ${render.inputChars} !== keptChars ${render.keptChars} + omittedBodyChars ${render.omittedBodyChars}`,
    );
  }

  const lost = render.omittedBodyChars > 0 || render.turnsOmitted > 0 || render.blocksDropped > 0;
  if (render.truncated !== lost) {
    failures.push(
      `truncated ${render.truncated} !== loss (omittedBodyChars ${render.omittedBodyChars}, turnsOmitted ${render.turnsOmitted}, blocksDropped ${render.blocksDropped})`,
    );
  }

  // Wire loss is set together with a marker or a starved marker, so a render
  // that reports no source-body or turn loss must not also report omitted
  // characters. The converse is not checked: a compact marker can lose chars
  // without carrying the number, so `charsOmitted` is not recomputable from
  // every text, and the audit must not pretend it is.
  if (!render.truncated && render.charsOmitted !== 0) {
    failures.push(
      `charsOmitted ${render.charsOmitted} without loss (truncated false)`,
    );
  }

  if (render.markers !== render.blockMarkers + render.gapMarkers) {
    failures.push(
      `markers ${render.markers} !== blockMarkers ${render.blockMarkers} + gapMarkers ${render.gapMarkers}`,
    );
  }

  if (render.markers > 0 && render.markerChars === 0) {
    failures.push(`markers ${render.markers} but markerChars is 0`);
  }
  if (render.markers === 0 && render.markerChars > 0) {
    failures.push(`markerChars ${render.markerChars} but markers is 0`);
  }

  if (render.budgetUnachievable === true && render.markers > 0) {
    failures.push(
      `budgetUnachievable with markers ${render.markers}: a loss that fit a marker was not starved`,
    );
  }
  if (render.truncated && render.markers === 0 && render.budgetUnachievable !== true) {
    failures.push(
      `budgetUnachievable ${render.budgetUnachievable}: a truncated loss with markers 0 fit no marker`,
    );
  }

  return { ok: failures.length === 0, failures };
}
