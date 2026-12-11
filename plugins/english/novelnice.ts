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

const clean = (value: unknown): string =>
  String(value ?? '')
    .replace(/\\u003c/gi, '<')
    .replace(/\\u003e/gi, '>')
    .replace(/\\u0026/gi, '&')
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

const UI_ACTION_TITLE_RE =
  /^(start reading|continue reading|read now|latest chapter|next chapter|prev(?:ious)? chapter)$/i;

const sanitizeChapterTitle = (
  rawTitle: string,
  chapterNumber: number,
): string => {
  let cleaned = clean(rawTitle);
  if (!cleaned || UI_ACTION_TITLE_RE.test(cleaned)) {
    return `Chapter ${chapterNumber}`;
  }
  const dupPrefixRe = new RegExp(
    `^chapter\\s+${chapterNumber}\\s*[-–—:|]\\s*chapter\\s+${chapterNumber}\\s*[:–—-]?\\s*`,
    'i',
  );
  if (dupPrefixRe.test(cleaned)) {
    const rest = cleaned.replace(dupPrefixRe, '').trim();
    cleaned = rest
      ? `Chapter ${chapterNumber}: ${rest}`
      : `Chapter ${chapterNumber}`;
  }
  return cleaned;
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
      /{[^{}]*(?:\\)?"@type(?:\\)?"\s*:\s*(?:\\)?"Book(?:\\)?"[\s\S]*?(?:\\)?"author(?:\\)?"\s*:\s*(\[[\s\S]*?\]|\{[\s\S]*?\}|"(?:\\"|[^"])*")/i,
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
  // 1. Links diretos de autor no DOM
  const domAuthors = $('a[href*="/novel-author/"], a[href*="/author/"]')
    .map((_, element) => clean($(element).text()))
    .get()
    .filter(Boolean);
  if (domAuthors.length) {
    return [...new Set(domAuthors)].join(', ');
  }

  // 2. JSON-LD / payload estruturado da novel
  if (jsonLd.author) {
    return jsonLd.author;
  }

  // 3. Bloco de DOM que contem o rotulo "Author:" dentro de main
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

  // 4. Payload serializado do Next.js (aspas normais ou escapadas)
  const payloadMatch = html.match(
    /(?:\\)?"author(?:\\)?"\s*:\s*(?:\[\s*\{\s*(?:\\)?"@type(?:\\)?"\s*:\s*(?:\\)?"Person(?:\\)?"\s*,\s*)?(?:\\)?"name(?:\\)?"\s*:\s*(?:\\)?"([^"\\]+)(?:\\)?"/i,
  );
  if (payloadMatch?.[1]) {
    const parsed = clean(payloadMatch[1]);
    if (parsed) return parsed;
  }

  // 5. Fallback no texto linear antes de Similar Novels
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
  // 1. Payload estruturado (aspas normais ou escapadas)
  const statusJsonMatch = html.match(
    /(?:\\)?"status(?:\\)?"\s*:\s*(?:\\)?"([^"\\]+)(?:\\)?"/i,
  );
  if (statusJsonMatch?.[1]) {
    const parsedStatus = statusFrom(statusJsonMatch[1]);
    if (parsedStatus !== NovelStatus.Unknown) {
      return parsedStatus;
    }
  }

  // 2. Bloco de metadados com rotulo "Status" antes de "Similar Novels"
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

  // 3. Fallback no bloco superior da novel antes de "Similar Novels"
  const headerBlockText = clean(
    $('main .rounded-lg').first().text() ||
      $('main').text().split('Similar Novels')[0],
  );
  const statusMatch = headerBlockText.match(
    /\b(Completed|Ongoing|On Hold|Hiatus|Dropped|Cancelled)\b/i,
  );
  return statusFrom(statusMatch?.[1] || '');
};

class NovelNicePlugin implements Plugin.PluginBase {
  id = 'novelnice';
  name = 'Novel Nice';
  icon = 'src/en/novelnice/icon.png';
  site = SITE;
  version = '2.4.3';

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
  ): { added: number; maxChapterNum: number; declaredTotal: number } {
    const $ = loadCheerio(html);
    const mainText = clean($('main').text());
    const chapterCountMatch = mainText.match(/([\d,]+)\s+Chapters?\b/i);
    const declaredTotal = chapterCountMatch
      ? Number(chapterCountMatch[1].replace(/,/g, ''))
      : 0;

    let added = 0;
    let maxChapterNum = 0;

    $('a[href*="/chapter-"], a[href*="' + cleanNovelPath + '/"]').each(
      (_, element) => {
        const link = $(element);
        const hrefPath = toPath(link.attr('href') || '');
        if (!hrefPath.startsWith(cleanNovelPath + '/')) return;

        const numFromPath = parseChapterNumber(hrefPath);
        const rawCandidate =
          link.attr('title') ||
          link
            .find('[class*="title"], [class*="chapter"], span, p')
            .first()
            .text() ||
          link.text();
        const numFromTitle = parseChapterNumber(rawCandidate);
        const chapterNumber = numFromPath ?? numFromTitle;

        if (!chapterNumber || !Number.isFinite(chapterNumber)) return;
        maxChapterNum = Math.max(maxChapterNum, chapterNumber);

        const name = sanitizeChapterTitle(rawCandidate, chapterNumber);
        const existing = byNumber.get(chapterNumber);

        if (!existing) {
          byNumber.set(chapterNumber, {
            name,
            path: hrefPath,
            chapterNumber,
          });
          added++;
        } else {
          if (
            existing.path === `${cleanNovelPath}/chapter-${chapterNumber}` &&
            hrefPath !== existing.path
          ) {
            existing.path = hrefPath;
          }
          if (
            existing.name === `Chapter ${chapterNumber}` &&
            name !== `Chapter ${chapterNumber}`
          ) {
            existing.name = name;
          }
        }
      },
    );

    return { added, maxChapterNum, declaredTotal };
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const cleanPath = toPath(novelPath);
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

    if (totalTarget > byNumber.size || byNumber.size >= 100) {
      const maxPages = Math.max(2, Math.ceil((totalTarget || 1000) / 50));
      for (let page = 2; page <= maxPages; page++) {
        try {
          const pageHtml = await this.fetchHtml(`${url}?page=${page}`);
          const res = this.extractChaptersFromHtml(
            pageHtml,
            cleanPath,
            byNumber,
          );
          totalTarget = Math.max(
            totalTarget,
            res.declaredTotal,
            res.maxChapterNum,
          );
          if (res.added === 0) break;
          if (totalTarget > 0 && byNumber.size >= totalTarget) break;
        } catch {
          break;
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

    let summary = clean(
      $('h3')
        .filter((_, element) => /synopsis/i.test($(element).text()))
        .first()
        .next()
        .text(),
    );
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
