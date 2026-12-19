import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { isIP } from 'node:net';

const playlistPath = process.argv[2] ?? 'live.txt';
const configPath = process.argv[3] ?? 'config.json';
const timeout = 6500;
const maximumPlaylistBytes = 512_000;
const videoProbeBytes = 2048;
const allowedProtocols = new Set(['http:', 'https:']);

function publicUrl(value, base) {
  const url = new URL(value, base);
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!allowedProtocols.has(url.protocol) || url.username || url.password ||
      /(?:^|\.)(?:localhost|local|internal)$/.test(host)) {
    throw new Error('地址格式异常');
  }
  if (isIP(host) === 4 && /^(?:0\.|10\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|127\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|(?:22[4-9]|23\d|24\d|25[0-5])\.)/.test(host)) {
    throw new Error('非公网地址');
  }
  if (isIP(host) === 6 && !/^[23]/.test(host)) {
    throw new Error('非公网地址');
  }
  return url;
}

async function request(value, { signal, limit, range, userAgent = 'TVBox-Playlist-Health' }) {
  let url = publicUrl(value);
  const headers = { 'user-agent': userAgent };
  if (range) headers.range = `bytes=0-${limit - 1}`;
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await fetch(url, { headers, signal, redirect: 'manual' });
    const next = response.headers.get('location');
    if ([301, 302, 303, 307, 308].includes(response.status) && next) {
      await response.body?.cancel();
      url = publicUrl(next, url);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('响应为空');
    const chunks = [];
    let size = 0;
    try {
      while (size < limit) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        const sample = chunk.subarray(0, limit - size);
        chunks.push(sample);
        size += sample.length;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return { url, bytes: Buffer.concat(chunks, size) };
  }
  throw new Error('重定向次数过多');
}

function readChannels(text) {
  let group = '';
  const channels = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const comma = line.indexOf(',');
    if (!line || comma < 1) continue;
    const name = line.slice(0, comma);
    const value = line.slice(comma + 1);
    if (value === '#genre#') {
      group = name;
      continue;
    }
    if (!group || !value.startsWith('http')) throw new Error(`无效频道行：${name}`);
    channels.push({ name, group, urls: value.split('#').filter(Boolean) });
  }
  if (!channels.length) throw new Error('直播频道表为空');
  return channels;
}

function videoSignature(bytes) {
  return (bytes.length > 188 && bytes[0] === 0x47 && bytes[188] === 0x47) ||
    bytes.toString('ascii', 0, 3) === 'FLV' ||
    /^(?:ftyp|styp|moof|moov)$/.test(bytes.toString('ascii', 4, 8));
}

function safeError(error) {
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return '超时';
  if (/^(?:HTTP \d{3}|地址格式异常|非公网地址|响应为空|重定向次数过多|不支持的公开配置格式|点播上游清单为空|上游点播清单为空|缺少点播或家庭直播入口)$/.test(error.message)) {
    return error.message;
  }
  return '连接或播放清单读取错误';
}

async function probe(value) {
  const signal = AbortSignal.timeout(timeout);
  let manifestFound = false;
  try {
    let current = await request(value, {
      signal, limit: maximumPlaylistBytes, range: !/\.m3u8(?:\?|$)/i.test(value),
    });
    let height = 0;
    for (let depth = 0; depth < 3; depth++) {
      if (videoSignature(current.bytes)) return { status: 'media', height, note: '' };
      const text = current.bytes.toString('utf8').replace(/^\uFEFF/, '').trimStart();
      if (!text.startsWith('#EXTM3U')) {
        return { status: manifestFound ? 'manifest' : 'failed', height, note: '未识别到 HLS 视频' };
      }
      manifestFound = true;
      const rows = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const variants = rows.flatMap((line, idx) => {
        if (!line.startsWith('#EXT-X-STREAM-INF:') || !rows[idx + 1] || rows[idx + 1].startsWith('#')) return [];
        const match = /RESOLUTION=\d+x(\d+)/.exec(line);
        return [{ path: rows[idx + 1], height: Number(match?.[1] ?? 0) }];
      });
      if (variants.length) {
        const variant = variants.find(item => item.height === 1080) ??
          variants.reduce((best, item) => item.height > best.height ? item : best);
        height = variant.height || height;
        current = await request(publicUrl(variant.path, current.url), { signal, limit: maximumPlaylistBytes });
        continue;
      }
      const dateTag = rows.findLast(row => row.startsWith('#EXT-X-PROGRAM-DATE-TIME:'));
      const programTime = Date.parse(dateTag?.slice('#EXT-X-PROGRAM-DATE-TIME:'.length) ?? '');
      if (Number.isFinite(programTime) && Date.now() - programTime > 6 * 60 * 60_000) {
        return { status: 'manifest', height, note: '清单时间超过 6 小时' };
      }
      if (!rows.some(row => row.startsWith('#EXTINF:'))) break;
      const segment = rows.findLast(row => !row.startsWith('#'));
      if (!segment) break;
      const sample = await request(publicUrl(segment, current.url), { signal, limit: videoProbeBytes, range: true });
      const hasVideo = videoSignature(sample.bytes);
      return {
        status: hasVideo ? 'media' : 'manifest',
        height,
        note: hasVideo ? '' : '分片格式未确认',
      };
    }
    return { status: 'manifest', height, note: '未确认视频分片' };
  } catch (error) {
    return { status: manifestFound ? 'manifest' : 'failed', height: 0, note: safeError(error) };
  }
}

async function checkChannels(channels) {
  const tasks = [...new Set(channels.flatMap(channel => channel.urls.slice(0, 2)))];
  const checks = new Map();
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < tasks.length) {
      const url = tasks[next++];
      checks.set(url, await probe(url));
    }
  }));
  return channels.map(channel => ({
    ...channel,
    results: channel.urls.slice(0, 2).map(url => checks.get(url)),
  }));
}

function parseJsonWithComments(text) {
  // Match strings before comment tokens so URLs and escaped quotes stay intact.
  const stringsOrComments = /"(?:\\[\s\S]|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g;
  const withoutComments = text.replace(stringsOrComments, token => token.startsWith('"') ? token : ' ');
  const stringsOrTrailingCommas = /"(?:\\[\s\S]|[^"\\])*"|,\s*(?=[}\]])/g;
  try {
    return JSON.parse(withoutComments.replace(stringsOrTrailingCommas, token => token.startsWith('"') ? token : ''));
  } catch {
    throw new Error('不支持的公开配置格式');
  }
}

function parsePublicProfile(bytes) {
  const text = bytes.toString('utf8').trim();
  if (/^(?:\{|\/\/|\/\*)/.test(text)) return parseJsonWithComments(text);
  // This public endpoint can serve a Base64-encoded JSON payload after an image.
  const marker = text.lastIndexOf('**');
  if (marker >= 0) {
    const payload = text.slice(marker + 2).trim();
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(payload) && payload.length % 4 === 0) {
      const decoded = Buffer.from(payload, 'base64').toString('utf8').trim();
      if (/^(?:\{|\/\/|\/\*)/.test(decoded)) return parseJsonWithComments(decoded);
    }
  }
  throw new Error('不支持的公开配置格式');
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  }
  return value;
}

async function publicChecks(config) {
  const findings = [];
  if (process.env.PAGES_CONFIG_URL) {
    try {
      const response = await request(process.env.PAGES_CONFIG_URL, {
        signal: AbortSignal.timeout(timeout), limit: maximumPlaylistBytes,
      });
      const published = parsePublicProfile(response.bytes);
      if (!published.sites?.length || published.lives?.[0]?.url !== config.lives[0].url) {
        throw new Error('缺少点播或家庭直播入口');
      }
      const listing = await request(published.lives[0].url, {
        signal: AbortSignal.timeout(timeout), limit: maximumPlaylistBytes,
      });
      findings.push(`Pages：${published.sites.length} 个点播站，${readChannels(listing.bytes.toString('utf8')).length} 个直播频道。`);
    } catch (error) {
      findings.push(`Pages 检查失败（${safeError(error)}），请核对发布状态。`);
    }
  }
  if (process.env.VOD_UPSTREAM_URL) {
    try {
      const response = await request(process.env.VOD_UPSTREAM_URL, {
        signal: AbortSignal.timeout(timeout), limit: maximumPlaylistBytes, userAgent: 'okhttp/3.15',
      });
      const current = parsePublicProfile(response.bytes);
      if (!current.sites?.length) throw new Error('上游点播清单为空');
      const { lives: currentLives, ...currentVod } = current;
      const { lives: publishedLives, ...publishedVod } = config;
      const unchanged = JSON.stringify(stable(currentVod)) === JSON.stringify(stable(publishedVod)) &&
        JSON.stringify(stable(currentLives ?? [])) === JSON.stringify(stable(publishedLives.slice(1)));
      findings.push(unchanged
        ? `点播上游：与仓库配置一致，${current.sites.length} 个站点。`
        : `点播上游：有更新，当前上游 ${current.sites.length} 个站点，仓库 ${config.sites.length} 个。核对后再合并。`);
    } catch (error) {
      findings.push(`点播上游检查未通过（${safeError(error)}），当前版本可以继续使用。`);
    }
  }
  return findings;
}

function cell(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('|', '\\|');
}

function describe(result) {
  if (!result) return '无备用';
  const status = { media: '视频分片可读', manifest: '仅清单可读', failed: '未通过' };
  return [status[result.status], result.height ? `${result.height}p` : '', result.note].filter(Boolean).join(' · ');
}

function report(channels, findings) {
  const primary = channels.filter(item => item.results[0]?.status === 'media').length;
  const alternate = channels.filter(item => item.results[0]?.status !== 'media' && item.results[1]?.status === 'media');
  const unresolved = channels.filter(item => item.results.every(result => result.status !== 'media'));
  const runAt = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', timeZone: 'Asia/Shanghai' }).format(new Date());
  const lines = [
    '# TVBox 每日检测',
    '',
    `北京时间 ${runAt}。共 ${channels.length} 台。主线视频分片可读 ${primary} 台，` +
      `主线未通过但首条备用可读 ${alternate.length} 台，未确认视频分片 ${unresolved.length} 台。`,
    '',
    ...findings.map(finding => `- ${finding}`),
    '- 每台检测主线路和首条备用。结果反映 GitHub runner 的网络，只验证清单与视频数据，手机实播请另行确认。',
    '',
    '## 优先复核',
    '',
  ];
  const attention = [...alternate, ...unresolved];
  if (attention.length) {
    lines.push('| 分组 | 频道 | 主线路 | 首条备用 |', '| --- | --- | --- | --- |',
      ...attention.map(row));
  } else {
    lines.push('所有频道的主线路均返回视频数据。');
  }
  lines.push('', '<details>', '<summary>查看全部频道</summary>', '',
    '| 分组 | 频道 | 主线路 | 首条备用 |', '| --- | --- | --- | --- |', ...channels.map(row), '', '</details>', '');
  return lines.join('\n');
}

function row(item) {
  return `| ${cell(item.group)} | ${cell(item.name)} | ${describe(item.results[0])} | ${describe(item.results[1])} |`;
}

const channels = readChannels(await readFile(playlistPath, 'utf8'));
const config = parsePublicProfile(await readFile(configPath));
if (!Array.isArray(config.sites) || !config.sites.length || !config.lives?.[0]?.url) {
  throw new Error('仓库配置缺少点播站或家庭直播入口');
}
const [channelChecks, findings] = await Promise.all([checkChannels(channels), publicChecks(config)]);
const markdown = report(channelChecks, findings);
await writeFile('tvbox-health-report.md', markdown);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown);
console.log(`Checked ${channels.length} channels and wrote tvbox-health-report.md`);
