import type { ResolvedTimeline } from "./compile";
import type { SrtCue } from "./srt";
import { frameToMs } from "./time";

export function computeSrtCues(timeline: ResolvedTimeline): SrtCue[] {
  const out: SrtCue[] = [];
  const intro = timeline.videos.find((v) => v.main && v.id === "intro-cover");
  const startFloor = intro ? intro.from + intro.durationInFrames : 0;
  const limit = Math.min(timeline.mainEndFrame, timeline.outro?.from ?? timeline.mainEndFrame);
  for (const cap of timeline.captions
    .filter((c) => !c.hidden)
    .toSorted((a, b) => a.from - b.from)) {
    if (
      !cap.text.trim() ||
      /[\r\n]/.test(cap.text) ||
      [...cap.text].some((c) => c !== "、" && /[\p{P}~～]/u.test(c))
    )
      throw new Error(`字幕 ${cap.id} 含标点、换行或空文字`);
    let spans = [
      {
        from: Math.max(startFloor, cap.from),
        to: Math.min(limit, cap.from + cap.durationInFrames),
      },
    ];
    for (const card of timeline.cardSpans)
      spans = spans.flatMap((s) =>
        card.to <= s.from || card.from >= s.to
          ? [s]
          : [
              { from: s.from, to: Math.min(s.to, card.from) },
              { from: Math.max(s.from, card.to), to: s.to },
            ],
      );
    for (const s of spans.filter((s) => s.to > s.from)) {
      const startMs = Math.round(frameToMs(s.from, timeline.fps)),
        endMs = Math.round(frameToMs(s.to, timeline.fps));
      if (endMs <= startMs) throw new Error(`字幕 ${cap.id} 时间无效`);
      if (out.length && startMs < (out.at(-1)?.endMs ?? 0))
        throw new Error(`字幕 ${cap.id} 与前条重叠`);
      out.push({ index: out.length + 1, startMs, endMs, text: cap.text });
    }
  }
  return out;
}
