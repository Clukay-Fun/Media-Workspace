import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { candidateScores, candidateVideoDuration } from "./daily-cover";

afterEach(() => vi.unstubAllEnvs());
it("空帧读取失败时重试相邻帧，二次失败给出长度原因", async () => {
  const root = await mkdtemp(join(tmpdir(), "mw-fake-ffmpeg-"));
  const file = join(root, "ffmpeg");
  await writeFile(file, `#!/bin/sh\ncase "$2" in 0.4) exit 0;; esac\nhead -c 129600 /dev/zero\n`);
  await chmod(file, 0o755);
  vi.stubEnv("MW_FFMPEG", file);
  const ok = await candidateScores("fake", 0, 1000, 30);
  expect(ok.scores.length).toBeGreaterThan(0);
  await writeFile(file, "#!/bin/sh\nexit 0\n");
  await expect(candidateScores("fake", 0, 1000, 30)).rejects.toThrow(/灰度数据 0 字节.*重试相邻帧/);
});

it("封面边界优先使用视频流时长", () => {
  expect(candidateVideoDuration({ durationMs: 1200, videoDurationMs: 1000 })).toBe(1000);
  expect(candidateVideoDuration({ durationMs: 1200 })).toBe(1200);
});
