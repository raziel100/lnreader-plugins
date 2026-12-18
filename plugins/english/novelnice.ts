import { fetchApi } from '@libs/fetch';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { Plugin } from '@/types/plugin';
import { load as loadCheerio } from 'cheerio';
import { NovelStatus } from '@libs/novelStatus';
import {
  checkResponse,
  createPluginError,
  PluginError,
} from '@libs/pluginError';

const SITE = 'https://novelnice.com/';

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const clean = (value: unknown): string =>
  String(value ?? '')
    .replace(/\\u003c/gi, '<')
    .replace(/\\u003e/gi, '>')
    .replace(/\\u0026/gi, '&')
    .replace(/&#x27;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\\"/g, '"')
    .replace(/\s+/g, ' ')
    .trim();

const toPath = (value: string): string => {
  try {
    return new URL(value, SITE).pathname.replace(/^\/+|\/+$/g, '');
  } catch {
    return value.replace(/^\/+|\/+$/g, '');
  }
};

const toNovelPathWithSlash = (value: string): string => {
  const cleanPath = toPath(value);
  return cleanPath ? `${cleanPath}/` : '';
};

const absoluteUrl = (value?: string): string | undefined => {
  if (!value) return undefined;
  try {
    return new URL(value, SITE).href;
  } catch {
    return undefined;
  }
};

const statusFrom = (value: string): NovelStatus => {
  const status = clean(value).toLowerCase();
  if (/completed|complete|finished/.test(status)) return NovelStatus.Completed;
  if (/hiatus|on hold/.test(status)) return NovelStatus.OnHiatus;
  if (/cancelled|canceled|dropped/.test(status)) return NovelStatus.Cancelled;
  if (/ongoing|on-going/.test(status)) return NovelStatus.Ongoing;
  return NovelStatus.Unknown;
};

const parseChapterNumber = (textOrPath: string): number | undefined => {
  const match = textOrPath.match(/(?:^|[^\d])chapter[-_\s#]*(\d+(?:\.\d+)?)/i);
  if (!match) return undefined;
  const num = Number(match[1]);
  return Number.isFinite(num) ? num : undefined;
};

const formatLongDate = (date: Date): string =>
  `${MONTHS[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;

const formatReleaseTime = (value?: string | null): string | undefined => {
  const raw = clean(value);
  if (!raw) return undefined;

  const dateOnlyMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const monthIndex = Number(dateOnlyMatch[2]) - 1;
    const day = Number(dateOnlyMatch[3]);
    if (monthIndex >= 0 && monthIndex < 12 && day >= 1 && day <= 31) {
      return `${MONTHS[monthIndex]} ${day}, ${year}`;
    }
  }

  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return formatLongDate(parsed);
  }

  return raw;
};

const isFormattedLongDate = (value?: string): boolean =>
  Boolean(value && /^[A-Z][a-z]+ \d{1,2}, \d{4}$/.test(value));

const UI_ACTION_TITLE_RE =
  /^(start reading|continue reading|read now|latest chapter|next chapter|prev(?:ious)? chapter)$/i;

const isBareChapterLabel = (text: string, chapterNumber: number): boolean => {
  const normalized = clean(text)
    .replace(/\([^)]*\)/g, '')
    .trim()
    .toLowerCase();
  return !normalized || normalized === `chapter ${chapterNumber}`;
};

const hasDescriptiveTitle = (name: string, chapterNumber: number): boolean => {
  const cleaned = clean(name);
  if (!cleaned) return false;
  if (isBareChapterLabel(cleaned, chapterNumber)) return false;
  const lower = cleaned.toLowerCase();
  const prefix = `chapter ${chapterNumber}`;
  if (lower === prefix) return false;
  if (lower.startsWith(prefix)) {
    const rest = cleaned.slice(prefix.length).trim();
    return Boolean(rest && !/^\([^)]*\)$/.test(rest));
  }
  return true;
};

const startsWithChapterPrefix = (
  text: string,
  chapterNumber: number,
): boolean => {
  const lower = clean(text).toLowerCase();
  const prefix = `chapter ${chapterNumber}`;
  if (!lower.startsWith(prefix)) return false;
  const nextChar = lower.charAt(prefix.length);
  return (
    nextChar === '' ||
    nextChar === ' ' ||
    nextChar === ':' ||
    nextChar === '-' ||
    nextChar === '–' ||
    nextChar === '—' ||
    nextChar === '('
  );
};

const stripDuplicateChapterPrefix = (
  text: string,
  chapterNumber: number,
): string => {
  const lower = text.toLowerCase();
  const prefix = `chapter ${chapterNumber}`;
  if (!lower.startsWith(prefix)) return text;

  const afterFirst = text.slice(prefix.length).replace(/^\s*[-–—:|]\s*/, '');
  if (!afterFirst.toLowerCase().startsWith(prefix)) return text;

  const afterSecond = afterFirst
    .slice(prefix.length)
    .replace(/^\s*[:–—-]\s*/, '')
    .trim();
  return afterSecond
    ? `Chapter ${chapterNumber}: ${afterSecond}`
    : `Chapter ${chapterNumber}`;
};

const sanitizeChapterTitle = (
  rawTitle: string,
  chapterNumber: number,
  altTitle?: string,
): string => {
  const normalizeSingle = (candidate: string): string => {
    const cleaned = clean(candidate);
    if (!cleaned || UI_ACTION_TITLE_RE.test(cleaned)) {
      return '';
    }
    return stripDuplicateChapterPrefix(cleaned, chapterNumber);
  };

  const cleanPrimary = normalizeSingle(rawTitle);
  const cleanSecondary = normalizeSingle(altTitle ?? '');
  const baseLabel =
    cleanPrimary && isBareChapterLabel(cleanPrimary, chapterNumber)
      ? cleanPrimary
      : `Chapter ${chapterNumber}`;

  if (cleanSecondary && cleanSecondary !== cleanPrimary) {
    if (startsWithChapterPrefix(cleanSecondary, chapterNumber)) {
      return cleanSecondary;
    }
    return `${baseLabel} - ${cleanSecondary}`;
  }

  return cleanPrimary || `Chapter ${chapterNumber}`;
};

const extractAuthorsFromUnknown = (input: unknown): string[] => {
  if (!input) return [];
  if (typeof input === 'string') {
    const val = clean(input);
    return val ? [val] : [];
  }
  if (Array.isArray(input)) {
    return input.flatMap(item => extractAuthorsFromUnknown(item));
  }
  if (typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    if (typeof obj.name === 'string' && clean(obj.name)) {
      return [clean(obj.name)];
    }
    if (obj.author) {
      return extractAuthorsFromUnknown(obj.author);
    }
  }
  return [];
};

const extractJsonLdBook = (
  $: ReturnType<typeof loadCheerio>,
  html: string,
): { author?: string; name?: string; image?: string } => {
  let author: string | undefined;
  let name: string | undefined;
  let image: string | undefined;

  const tryParseJsonText = (raw: string | undefined | null) => {
    if (!raw) return;
    const normalized = raw
      .replace(/\\u003c/gi, '<')
      .replace(/\\u003e/gi, '>')
      .replace(/\\u0026/gi, '&')
      .trim();
    try {
      const parsed = JSON.parse(normalized);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (item && typeof item === 'object' && item['@type'] === 'Book') {
          if (!name && typeof item.name === 'string') {
            name = clean(item.name);
          }
          if (!image && typeof item.image === 'string') {
            image = item.image;
          }
          if (!author && item.author) {
            const names = extractAuthorsFromUnknown(item.author);
            if (names.length) {
              author = [...new Set(names)].join(', ');
            }
          }
        }
      }
    } catch {
      // ignora JSON malformado
    }
  };

  $('script[type="application/ld+json"]').each((_, el) => {
    tryParseJsonText($(el).html());
  });

  if (!author) {
    const bookBlockMatch = html.match(
      /{[^{}]*"@type"\s*:\s*"Book"[\s\S]*?"author"\s*:\s*(\[[\s\S]*?\]|{[\s\S]*?}|"(?:\\"|[^"])*")/i,
    );
    if (bookBlockMatch?.[1]) {
      const candidateJson = bookBlockMatch[1].replace(/\\"/g, '"');
      tryParseJsonText(candidateJson);
      if (!author) {
        const nameMatch = candidateJson.match(/"name"\s*:\s*"([^"]+)"/i);
        if (nameMatch?.[1]) {
          author = clean(nameMatch[1]);
        }
      }
    }
  }

  return { author, name, image };
};

const extractNovelAuthor = (
  $: ReturnType<typeof loadCheerio>,
  html: string,
  jsonLd: { author?: string },
): string | undefined => {
  const domAuthors = $('a[href*="/novel-author/"], a[href*="/author/"]')
    .map((_, element) => clean($(element).text()))
    .get()
    .filter(Boolean);
  if (domAuthors.length) {
    return [...new Set(domAuthors)].join(', ');
  }

  if (jsonLd.author) {
    return jsonLd.author;
  }

  let blockAuthor: string | undefined;
  $('main span, main div, main p, main li').each((_, el) => {
    if (blockAuthor) return;
    const text = clean($(el).text());
    if (/^Author\s*:/i.test(text) && text.length < 140) {
      const extracted = clean(text.replace(/^Author\s*:/i, ''));
      if (extracted) {
        blockAuthor = extracted;
      }
    }
  });
  if (blockAuthor) {
    return blockAuthor;
  }

  const unescaped = html.replace(/\\"/g, '"');
  const payloadMatch = unescaped.match(
    /"author"\s*:\s*(?:\[\s*{\s*"@type"\s*:\s*"Person"\s*,\s*)?"name"\s*:\s*"([^"]+)"/i,
  );
  if (payloadMatch?.[1]) {
    const parsed = clean(payloadMatch[1]);
    if (parsed) return parsed;
  }

  const headerText = clean($('main').text().split('Similar Novels')[0]);
  const labelMatch = headerText.match(
    /\bAuthor\s*:\s*(.+?)(?=\s+(?:Status|Chapters|Rating|Views|Genre|Synopsis|Start Reading)\b|$)/i,
  );
  if (labelMatch?.[1]) {
    const parsed = clean(labelMatch[1]);
    if (parsed) return parsed;
  }

  return undefined;
};

const extractNovelStatus = (
  $: ReturnType<typeof loadCheerio>,
  html: string,
): NovelStatus => {
  const unescaped = html.replace(/\\"/g, '"');
  const statusJsonMatch = unescaped.match(/"status"\s*:\s*"([^"]+)"/i);
  if (statusJsonMatch?.[1]) {
    const parsedStatus = statusFrom(statusJsonMatch[1]);
    if (parsedStatus !== NovelStatus.Unknown) {
      return parsedStatus;
    }
  }

  const statusCardText = $('main div')
    .filter((_, el) => {
      const text = clean($(el).text());
      return (
        /\bStatus\b/i.test(text) &&
        text.length < 60 &&
        !text.includes('Similar Novels')
      );
    })
    .first()
    .text();

  if (statusCardText) {
    const parsedCard = statusFrom(statusCardText);
    if (parsedCard !== NovelStatus.Unknown) {
      return parsedCard;
    }
  }

  const headerBlockText = clean(
    $('main .rounded-lg').first().text() ||
      $('main').text().split('Similar Novels')[0],
  );
  const statusMatch = headerBlockText.match(
    /\b(Completed|Ongoing|On Hold|Hiatus|Dropped|Cancelled)\b/i,
  );
  return statusFrom(statusMatch?.[1] || '');
};

type ApiChapterEntry = {
  chapterNumber?: number;
  title?: string;
  titleExtend?: string | null;
  slug?: string;
  publishedAt?: string;
};

class NovelNicePlugin implements Plugin.PluginBase {
  id = 'novelnice';
  name = 'Novel Nice';
  icon = 'src/en/novelnice/icon.png';
  site = SITE;
  version = '2.4.14';

  filters = {
    genre: {
      type: FilterTypes.Picker,
      label: 'Genre',
      value: '',
      options: [
        { label: 'All Genres', value: '' },
        { label: 'Action', value: 'action' },
        { label: 'Adventure', value: 'adventure' },
        { label: 'Comedy', value: 'comedy' },
        { label: 'Drama', value: 'drama' },
        { label: 'Eastern', value: 'eastern' },
        { label: 'Fantasy', value: 'fantasy' },
        { label: 'Game', value: 'game' },
        { label: 'Historical', value: 'historical' },
        { label: 'Horror', value: 'horror' },
        { label: 'Josei', value: 'josei' },
        { label: 'Martial Arts', value: 'martial-arts' },
        { label: 'Mystery', value: 'mystery' },
        { label: 'Psychological', value: 'psychological' },
        { label: 'Romance', value: 'romance' },
        { label: 'School Life', value: 'school-life' },
        { label: 'Sci-fi', value: 'sci-fi' },
        { label: 'Shounen', value: 'shounen' },
        { label: 'Slice of Life', value: 'slice-of-life' },
        { label: 'Supernatural', value: 'supernatural' },
        { label: 'Urban', value: 'urban' },
        { label: 'Wuxia', value: 'wuxia' },
        { label: 'Xianxia', value: 'xianxia' },
        { label: 'Xuanhuan', value: 'xuanhuan' },
      ],
    },
    status: {
      type: FilterTypes.Picker,
      label: 'Status',
      value: '',
      options: [
        { label: 'All Status', value: '' },
        { label: 'Ongoing', value: 'ongoing' },
        { label: 'Completed', value: 'completed' },
        { label: 'On Hold', value: 'hiatus' },
      ],
    },
    sort: {
      type: FilterTypes.Picker,
      label: 'Sort',
      value: 'latest',
      options: [
        { label: 'Latest Update', value: 'latest' },
        { label: 'Most Viewed', value: 'views' },
        { label: 'Top Rated', value: 'rating' },
        { label: 'Newest Added', value: 'newest' },
        { label: 'Title A-Z', value: 'az' },
      ],
    },
  } satisfies Filters;

  private async fetchHtml(url: string): Promise<string> {
    const response = await fetchApi(url, {
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        Referer: SITE,
      },
    });
    checkResponse(response);
    return response.text();
  }

  private async fetchChaptersApiPage(
    slug: string,
    page: number,
    limit: number,
    sort: 'asc' | 'desc',
  ): Promise<{ chapters: ApiChapterEntry[]; total: number }> {
    const params = new URLSearchParams({
      page: String(page),
      limit: String(limit),
      sort,
    });
    const url = `${SITE}api/novels/${encodeURIComponent(slug)}/chapters?${params.toString()}`;
    const response = await fetchApi(url, {
      headers: {
        Accept: 'application/json,text/plain,*/*',
        Referer: `${SITE}read/${slug}`,
      },
    });
    checkResponse(response);
    const data = (await response.json()) as {
      chapters?: ApiChapterEntry[];
      total?: number;
    };
    return {
      chapters: Array.isArray(data?.chapters) ? data.chapters : [],
      total: Number(data?.total ?? 0),
    };
  }

  private upsertChapterEntry(
    cleanNovelPath: string,
    byNumber: Map<number, Plugin.ChapterItem>,
    chapterNumber: number,
    primaryTitle: string,
    altTitle?: string,
    slugOrPath?: string,
    releaseTime?: string,
  ) {
    if (!chapterNumber || !Number.isFinite(chapterNumber)) return;

    const resolvedPath = slugOrPath
      ? toPath(slugOrPath).includes('/')
        ? toPath(slugOrPath)
        : `${cleanNovelPath}/${toPath(slugOrPath)}`
      : `${cleanNovelPath}/chapter-${chapterNumber}`;

    const name = sanitizeChapterTitle(primaryTitle, chapterNumber, altTitle);
    const normalizedReleaseTime = formatReleaseTime(releaseTime);
    const existing = byNumber.get(chapterNumber);

    if (!existing) {
      byNumber.set(chapterNumber, {
        name,
        path: resolvedPath,
        chapterNumber,
        ...(normalizedReleaseTime
          ? { releaseTime: normalizedReleaseTime }
          : {}),
      });
    } else {
      if (
        existing.path === `${cleanNovelPath}/chapter-${chapterNumber}` &&
        resolvedPath !== existing.path
      ) {
        existing.path = resolvedPath;
      }
      const existingHasTitle = hasDescriptiveTitle(
        existing.name,
        chapterNumber,
      );
      const candidateHasTitle = hasDescriptiveTitle(name, chapterNumber);

      if (!existingHasTitle && candidateHasTitle) {
        existing.name = name;
      }

      if (
        normalizedReleaseTime &&
        (!existing.releaseTime || isFormattedLongDate(normalizedReleaseTime))
      ) {
        existing.releaseTime = normalizedReleaseTime;
      }
    }
  }

  private parseNovelCards(html: string): Plugin.NovelItem[] {
    const $ = loadCheerio(html);
    const novels: Plugin.NovelItem[] = [];
    const seen = new Set<string>();

    $('a[href^="/read/"]').each((_, element) => {
      const link = $(element);
      const rawPath = toPath(link.attr('href') || '');
      if (!/^read\/[^/]+$/.test(rawPath)) return;

      const path = toNovelPathWithSlash(rawPath);
      if (seen.has(path)) return;

      const image = link.find('img').first();
      if (!image.length) return;
      const name = clean(
        image.attr('alt') || link.find('h2,h3,h4').first().text(),
      );
      if (!name) return;

      seen.add(path);
      novels.push({
        name,
        path,
        cover: absoluteUrl(image.attr('src') || image.attr('data-src')),
      });
    });

    return novels;
  }

  async popularNovels(
    pageNo: number,
    {
      showLatestNovels,
      filters,
    }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const params = new URLSearchParams();
    if (pageNo > 1) params.set('page', String(pageNo));
    if (filters.genre.value) params.set('genre', filters.genre.value);
    if (filters.status.value) params.set('status', filters.status.value);
    params.set('sort', showLatestNovels ? 'latest' : filters.sort.value);

    const html = await this.fetchHtml(SITE + 'novels?' + params.toString());
    return this.parseNovelCards(html);
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const params = new URLSearchParams({ q: searchTerm });
    if (pageNo > 1) params.set('page', String(pageNo));
    const html = await this.fetchHtml(SITE + 'novels?' + params.toString());
    return this.parseNovelCards(html);
  }

  private extractChaptersFromHtml(
    html: string,
    cleanNovelPath: string,
    byNumber: Map<number, Plugin.ChapterItem>,
  ): { maxChapterNum: number; declaredTotal: number } {
    const $ = loadCheerio(html);
    const mainText = clean($('main').text());
    const chapterCountMatch = mainText.match(/([\d,]+)\s+Chapters?\b/i);
    const declaredTotal = chapterCountMatch
      ? Number(chapterCountMatch[1].replace(/,/g, ''))
      : 0;

    let maxChapterNum = 0;

    const altTitleByChapter = new Map<number, string>();
    const altTitleBySlug = new Map<string, string>();
    const chapterLinkSelector = `a[href*="/chapter-"], a[href*="${cleanNovelPath}/"]`;

    $(chapterLinkSelector).each((_, element) => {
      const link = $(element);
      const hrefPath = toPath(link.attr('href') || '');
      if (!hrefPath.startsWith(`${cleanNovelPath}/`)) return;

      const numFromPath = parseChapterNumber(hrefPath);
      const paragraphs = link
        .find('p')
        .map((__, pEl) => clean($(pEl).text()))
        .get()
        .filter(Boolean);

      const altFromParagraphs =
        paragraphs.length >= 2
          ? paragraphs[1]
          : paragraphs.length === 1 &&
              numFromPath &&
              !isBareChapterLabel(paragraphs[0], numFromPath)
            ? paragraphs[0]
            : undefined;

      if (altFromParagraphs) {
        altTitleBySlug.set(hrefPath, altFromParagraphs);
        if (numFromPath) {
          altTitleByChapter.set(numFromPath, altFromParagraphs);
        }
      }
    });

    const nextPayload = html.replace(/\\"/g, '"');
    const initialChaptersMatch = nextPayload.match(
      /"initialChapters"\s*:\s*(\[[\s\S]*?\])(?:,|\})/,
    );
    if (initialChaptersMatch?.[1]) {
      try {
        const parsedChapters = JSON.parse(initialChaptersMatch[1]);
        if (Array.isArray(parsedChapters)) {
          for (const item of parsedChapters as ApiChapterEntry[]) {
            if (item && typeof item === 'object') {
              const chNum = Number(item.chapterNumber);
              if (!Number.isFinite(chNum)) continue;
              maxChapterNum = Math.max(maxChapterNum, chNum);
              const extTitle = clean(item.titleExtend || '');
              const baseTitle = clean(item.title || `Chapter ${chNum}`);
              if (extTitle && !altTitleByChapter.has(chNum)) {
                altTitleByChapter.set(chNum, extTitle);
              }
              this.upsertChapterEntry(
                cleanNovelPath,
                byNumber,
                chNum,
                baseTitle,
                extTitle || undefined,
                item.slug,
                item.publishedAt,
              );
            }
          }
        }
      } catch {
        // ignora payload malformado
      }
    }

    $(chapterLinkSelector).each((_, element) => {
      const link = $(element);
      const hrefPath = toPath(link.attr('href') || '');
      if (!hrefPath.startsWith(`${cleanNovelPath}/`)) return;

      const numFromPath = parseChapterNumber(hrefPath);
      const paragraphs = link
        .find('p')
        .map((__, pEl) => clean($(pEl).text()))
        .get()
        .filter(Boolean);

      const primaryTitle =
        link.attr('title') ||
        paragraphs[0] ||
        link
          .find('[class*="title"], [class*="chapter"], span')
          .first()
          .text() ||
        link.text();

      const numFromTitle = parseChapterNumber(primaryTitle);
      const chapterNumber = numFromPath ?? numFromTitle;

      if (!chapterNumber || !Number.isFinite(chapterNumber)) return;
      maxChapterNum = Math.max(maxChapterNum, chapterNumber);

      const domDate = clean(link.children('span').last().text());
      const releaseTime =
        domDate && !UI_ACTION_TITLE_RE.test(domDate) ? domDate : undefined;

      const altTitle =
        altTitleBySlug.get(hrefPath) || altTitleByChapter.get(chapterNumber);

      this.upsertChapterEntry(
        cleanNovelPath,
        byNumber,
        chapterNumber,
        primaryTitle,
        altTitle,
        hrefPath,
        releaseTime,
      );
    });

    return { maxChapterNum, declaredTotal };
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const cleanPath = toPath(novelPath);
    const slug = cleanPath.replace(/^read\//i, '').replace(/\/+$/g, '');
    const path = toNovelPathWithSlash(cleanPath);
    const url = SITE + cleanPath;
    const html = await this.fetchHtml(url);
    const $ = loadCheerio(html);
    const jsonLd = extractJsonLdBook($, html);

    const name = clean(
      $('main h1').first().text() ||
        jsonLd.name ||
        $('meta[property="og:title"]').attr('content'),
    ).replace(/\s+[—|-]\s+Read Novel Online Free.*$/i, '');
    if (!name) {
      throw createPluginError(PluginError.NovelNotFound, { url });
    }

    const cover = absoluteUrl(
      jsonLd.image || $('meta[property="og:image"]').attr('content'),
    );

    const author = extractNovelAuthor($, html, jsonLd);

    const genres = $('a[href^="/novel-genre/"], a[href^="/genre/"]')
      .map((_, element) => clean($(element).text()))
      .get()
      .filter(Boolean);

    const status = extractNovelStatus($, html);

    const byNumber = new Map<number, Plugin.ChapterItem>();
    const firstPage = this.extractChaptersFromHtml(html, cleanPath, byNumber);

    let totalTarget = Math.max(
      firstPage.declaredTotal,
      firstPage.maxChapterNum,
    );

    if (slug && (totalTarget > byNumber.size || byNumber.size >= 50)) {
      const limit = 100;
      const estimatedTotal = totalTarget || 1000;
      const totalPages = Math.max(1, Math.ceil(estimatedTotal / limit));
      let consecutiveErrors = 0;

      for (let page = 1; page <= totalPages; page++) {
        try {
          const apiPage = await this.fetchChaptersApiPage(
            slug,
            page,
            limit,
            'asc',
          );
          consecutiveErrors = 0;
          if (apiPage.total > 0) {
            totalTarget = Math.max(totalTarget, apiPage.total);
          }
          if (!apiPage.chapters.length) {
            break;
          }
          for (const item of apiPage.chapters) {
            const chNum = Number(item.chapterNumber);
            if (!Number.isFinite(chNum)) continue;
            const baseTitle = clean(item.title || `Chapter ${chNum}`);
            const extTitle = clean(item.titleExtend || '') || undefined;
            this.upsertChapterEntry(
              cleanPath,
              byNumber,
              chNum,
              baseTitle,
              extTitle,
              item.slug,
              item.publishedAt,
            );
          }
        } catch {
          consecutiveErrors++;
          if (consecutiveErrors >= 2) break;
        }
      }
    }

    const upperBound = Math.max(totalTarget, ...Array.from(byNumber.keys()), 0);
    for (let number = 1; number <= upperBound; number++) {
      if (!byNumber.has(number)) {
        byNumber.set(number, {
          name: `Chapter ${number}`,
          path: `${cleanPath}/chapter-${number}`,
          chapterNumber: number,
        });
      }
    }

    const chapters = Array.from(byNumber.values()).sort(
      (a, b) => (a.chapterNumber || 0) - (b.chapterNumber || 0),
    );

    let summary = '';
    const synopsisHeading = $('h2, h3')
      .filter((_, element) => /synopsis/i.test($(element).text()))
      .first();
    if (synopsisHeading.length) {
      const synopsisBlock = synopsisHeading.parent();
      const fullDiv = synopsisBlock.find('.whitespace-pre-line').first();
      summary = clean(
        fullDiv.length ? fullDiv.text() : synopsisHeading.next().text(),
      );
    }
    if (!summary) {
      const rscSynopsisMatch = html
        .replace(/\\"/g, '"')
        .match(
          /"SynopsisBox"\s*,\s*null\s*,\s*\{\s*"text"\s*:\s*"((?:[^"\\]|\\.)*)"/,
        );
      if (rscSynopsisMatch?.[1]) {
        summary = clean(rscSynopsisMatch[1]);
      }
    }
    if (!summary) {
      summary = clean($('meta[name="description"]').attr('content'));
    }
    summary = summary.replace(/^Description\s*/i, '');

    return {
      path,
      name,
      cover,
      author,
      genres: [...new Set(genres)].join(', ') || undefined,
      status,
      summary: summary || undefined,
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const path = toPath(chapterPath);
    const url = SITE + path;
    const $ = loadCheerio(await this.fetchHtml(url));
    const content = $('.chapter-prose').first();
    content.find('script,style,nav,header,footer,button,form,aside').remove();
    const html = content.html();
    if (!html || !clean(content.text())) {
      throw createPluginError(PluginError.EmptyContent, { url });
    }
    return html;
  }

  resolveUrl = (path: string): string => absoluteUrl(path) || SITE;
}

export default new NovelNicePlugin();
