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
    .replace(/\s+/g, ' ')
    .trim();

const toPath = (value: string): string => {
  try {
    return new URL(value, SITE).pathname.replace(/^\/+|\/+$/g, '');
  } catch {
    return value.replace(/^\/+|\/+$/g, '');
  }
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

class NovelNicePlugin implements Plugin.PluginBase {
  id = 'novelnice';
  name = 'Novel Nice';
  icon = 'src/en/novelnice/icon.png';
  site = SITE;
  version = '2.4.2';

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
      const path = toPath(link.attr('href') || '');
      if (!/^read\/[^/]+$/.test(path) || seen.has(path)) return;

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

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const path = toPath(novelPath);
    const url = SITE + path;
    const html = await this.fetchHtml(url);
    const $ = loadCheerio(html);

    const name = clean(
      $('main h1').first().text() ||
        $('meta[property="og:title"]').attr('content'),
    ).replace(/\s+[—|-]\s+Read Novel Online Free.*$/i, '');
    if (!name) {
      throw createPluginError(PluginError.NovelNotFound, { url });
    }

    const cover = absoluteUrl($('meta[property="og:image"]').attr('content'));
    const authors = $('a[href^="/novel-author/"]')
      .map((_, element) => clean($(element).text()))
      .get()
      .filter(Boolean);
    const genres = $('a[href^="/novel-genre/"]')
      .map((_, element) => clean($(element).text()))
      .get()
      .filter(Boolean);

    const mainText = clean($('main').text());
    const statusMatch = mainText.match(
      /\b(Completed|Ongoing|On Hold|Hiatus|Dropped|Cancelled)\b/i,
    );
    const chapterCountMatch = mainText.match(/([\d,]+)\s+Chapters\b/i);
    let chapterCount = chapterCountMatch
      ? Number(chapterCountMatch[1].replace(/,/g, ''))
      : 0;

    $('a[href^="/' + path + '/chapter-"]').each((_, element) => {
      const chapterPath = toPath($(element).attr('href') || '');
      const number = Number(
        chapterPath.match(/chapter-(\d+(?:\.\d+)?)$/i)?.[1],
      );
      if (Number.isFinite(number))
        chapterCount = Math.max(chapterCount, number);
    });

    const chapters: Plugin.ChapterItem[] = [];
    for (let number = 1; number <= chapterCount; number++) {
      chapters.push({
        name: 'Chapter ' + number,
        path: path + '/chapter-' + number,
        chapterNumber: number,
      });
    }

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
      author: [...new Set(authors)].join(', ') || undefined,
      genres: [...new Set(genres)].join(', ') || undefined,
      status: statusFrom(statusMatch?.[1] || ''),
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
