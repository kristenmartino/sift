"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import dynamic from "next/dynamic";
import Link from "next/link";
import { CATEGORIES, VALID_CATEGORIES, COMPARE_SOURCES, CUSTOM_TOPIC_COLORS } from "@/lib/constants";
import { COPY } from "@/lib/copy";
import { comparisonDate, comparisonProvenance, eligibleComparisonExample } from "@/lib/comparison";
import { compareDraftReturnTo, compareDraftSignInHref, type CompareDraft } from "@/lib/compareDraft";
import { civicBoost, weightedCivicLinks } from "@/lib/civicWeight";
import { reportError } from "@/lib/observability";
import { timeAgo } from "@/lib/utils";
import { useNewsLoader, useBookmarks, useTheme, useTopicSearch, useCompare, useCustomTopics } from "@/lib/hooks";
import UsageView from "./analytics/UsageView";
import ArticleCard from "./ArticleCard";
import CoachStrip from "./CoachStrip";
import StoryCard from "./StoryCard";
import SkeletonCard from "./SkeletonCard";
import EmptyState from "./EmptyState";
import ErrorState from "./ErrorState";
import SiftLogo from "./SiftLogo";
import CoveragePreview from "./CoveragePreview";
import FeedControls from "./FeedControls";
import { selectSavedArticles, selectLoadedFeed, type FeedOrder, type FeedWindow, type FeedFormat } from "@/lib/feedView";
import type { Article, CustomTopic, DailyCompareExample, FeedItem, CategoryId } from "@/lib/types";

// Code-split: these surfaces only render on user intent (Cmd+K search,
// "+" topic-create, async compare response). Deferring their JS shaves
// ~240 KiB of unused-on-first-paint bundle from Lighthouse.
const TopicSearch = dynamic(() => import("./TopicSearch"), { ssr: false });
const TopicModal = dynamic(() => import("./TopicModal"), { ssr: false });
const CompareView = dynamic(() => import("./CompareView"), { ssr: false });

import { CompareSourcesProvider, useCompareSources } from "./CompareSources";
import { compareDefaults, compareStorySources, resolveCompareSource, type CompareSource } from "@/lib/compareSources";
import { compareSessionRefreshTarget } from "@/lib/compareSession";

// Stable empty list — keeps the derived bookmarked-articles value referentially
// equal across renders while the bookmarks view is closed.
const NO_ARTICLES: Article[] = [];

// ─── Component ──────────────────────────────────────────

// Read URL params once on mount (avoids re-reading on every render)
function useInitialParams() {
  const searchParams = useSearchParams();
  const [initial] = useState(() => ({
    category: (() => {
      const param = searchParams.get("category");
      return param && VALID_CATEGORIES.has(param as CategoryId) ? param as CategoryId : "top";
    })(),
    view: searchParams.get("view"),
    // Shared compare links: ?compare=<topic>&sources=<key,key>. Read once —
    // the URL-sync effect below owns the address bar from then on.
    compare: searchParams.get("compare"),
    compareSources: searchParams.get("sources"),
  }));
  return initial;
}

/**
 * The compare a shared ?compare= link asks for, resolved once at mount, or
 * null when there isn't one.
 *
 * This used to be assembled inside an effect that then called four setters.
 * That is `react-hooks/set-state-in-effect`: state derivable at first render
 * should be derived there, not written back a render later. Deriving it here
 * also removes the frame where the feed rendered before compare took over.
 */
function compareSeedFrom(params: {
  compare: string | null;
  compareSources: string | null;
}, sources: readonly CompareSource[]): { topic: string; sources: string[] } | null {
  const topic = params.compare?.trim();
  if (!topic || topic.length < 3) return null;
  const validKeys = (params.compareSources ?? "")
    .split(",")
    .flatMap((key) => { const match = resolveCompareSource(key, sources); return match ? [match.key] : []; });
  return {
    topic,
    sources: new Set(validKeys).size >= 2 ? [...new Set(validKeys)].slice(0, 5) : compareDefaults("top", sources),
  };
}

interface NewsAggregatorProps {
  userId: string | null;
  authSlot: React.ReactNode;
  compareSources?: readonly CompareSource[];
}

export default function NewsAggregator(props: NewsAggregatorProps) {
  return <CompareSourcesProvider value={props.compareSources ?? COMPARE_SOURCES}><NewsAggregatorContent {...props} /></CompareSourcesProvider>;
}

function NewsAggregatorContent({ userId, authSlot }: NewsAggregatorProps) {
  const compareSources = useCompareSources();
  const initialParams = useInitialParams();
  // A shared compare link wins the first render over ?view=bookmarks, which is
  // the precedence the effect below used to establish one render late.
  const [compareSeed] = useState(() => compareSeedFrom(initialParams, compareSources));

  const [activeCategory, setActiveCategory] = useState<CategoryId>(initialParams.category);
  const [showBookmarks, setShowBookmarks] = useState(
    initialParams.view === "bookmarks" && !compareSeed,
  );
  const [searchMode, setSearchMode] = useState(false);
  const [compareMode, setCompareMode] = useState(compareSeed !== null);
  const [compareInputValue, setCompareInputValue] = useState(compareSeed?.topic ?? "");
  const [selectedSources, setSelectedSources] = useState<string[]>(
    compareSeed?.sources ?? compareDefaults("top", compareSources),
  );
  const [sourcesExpanded, setSourcesExpanded] = useState(false);
  const [compareEntry, setCompareEntry] = useState<ReturnType<typeof compareStorySources> | null>(null);
  useEffect(() => {
    if (compareEntry) window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  }, [compareEntry]);
  const [viewStartedAt, setViewStartedAt] = useState(Date.now);
  const [feedOrder, setFeedOrder] = useState<FeedOrder>("recommended");
  const [feedWindow, setFeedWindow] = useState<FeedWindow>("all");
  const [feedFormat, setFeedFormat] = useState<FeedFormat>("all");

  const [activeCustomTopic, setActiveCustomTopic] = useState<CustomTopic | null>(null);
  const [showTopicModal, setShowTopicModal] = useState(false);

  const [categoryFading, setCategoryFading] = useState(false);
  const [refreshed, setRefreshed] = useState(false);
  const pillContainerRef = useRef<HTMLDivElement>(null);
  const [indicatorStyle, setIndicatorStyle] = useState<{ left: number; width: number } | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<{ topic: CustomTopic; timer: ReturnType<typeof setTimeout> } | null>(null);

  const { articles, stories, loading, error, slow, lastUpdated, loadCategory } = useNewsLoader();
  const { bookmarks, toggle: toggleBookmark, count: bookmarkCount } = useBookmarks(userId);
  const { topics: customTopics, add: addCustomTopic, remove: removeCustomTopic, canAdd: canAddTopic } = useCustomTopics(userId);
  const { dark: darkMode, toggle: toggleDark, mounted } = useTheme();
  const {
    articles: topicArticles,
    loading: topicLoading,
    error: topicError,
    slow: topicSlow,
    matchQuality,
    fallbackUsed,
    keywordOnly,
    query: topicQuery,
    search: searchTopic,
    clear: clearTopicSearch,
  } = useTopicSearch();

  const refreshCompareSession = useCallback((topic: string, sources?: string[]) => {
    if (!sources) return false;
    try {
      const target = compareSessionRefreshTarget(userId, { topic, sources }, compareSources, window.sessionStorage);
      if (!target) return false;
      window.location.replace(target);
      return true;
    } catch { return false; }
  }, [userId, compareSources]);

  const {
    requestId: compareRequestId,
    topic: compareTopic,
    comparison: compareComparison,
    sourcesChecked: compareAnalyzedSources,
    provenance: compareProvenance,
    claims: compareClaims,
    durationMs: compareDuration,
    loading: compareLoading,
    error: compareError,
    slow: compareSlow,
    stage: compareStage,
    sourcesDone: compareSourcesDone,
    compare: runCompare,
    clear: clearCompare,
  } = useCompare(refreshCompareSession);

  // The anonymous daily example — fetched once, when a signed-out visitor
  // opens compare mode (or anyone hits the 401 wall). One cached Postgres
  // read; see app/api/compare/daily.
  const [dailyExample, setDailyExample] = useState<DailyCompareExample | null>(null);
  const dailyFetchedRef = useRef(false);
  useEffect(() => {
    const wantsDaily =
      (compareMode && !userId) || compareError === "Unauthorized";
    if (!wantsDaily || dailyFetchedRef.current) return;
    dailyFetchedRef.current = true;
    fetch("/api/compare/daily")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: DailyCompareExample | null) => setDailyExample(eligibleComparisonExample(data)))
      .catch((err) => {
        // No example is a quiet degrade — the sign-in empty state stands in —
        // but the fetch failing is still worth a warning.
        reportError("NewsAggregator.dailyCompareExample", err, {
          level: "warning",
        });
      });
  }, [compareMode, userId, compareError]);

  useEffect(() => {
    loadCategory(activeCategory);
  }, [activeCategory, loadCategory]);

  // Run a shared ?compare= link on arrival. Once only — after this, compare
  // state belongs to the user's own clicks. Signed-out visitors land on the
  // sign-in empty state via the 401 path, which is the funnel until the
  // anonymous daily example covers them.
  // The state this needs is already seeded above; all that is left here is the
  // network call, which is what an effect is actually for.
  const compareFromUrlRan = useRef(false);
  useEffect(() => {
    if (compareFromUrlRan.current || !compareSeed || !userId) return;
    compareFromUrlRan.current = true;
    runCompare(compareSeed.topic, compareSeed.sources);
  }, [compareSeed, runCompare, userId]);

  // Sync state to URL (shallow replace, no scroll). Compare wins the address
  // bar while active so the result screen is linkable — the single most
  // impressive artifact the product makes should be able to leave it.
  useEffect(() => {
    const params = new URLSearchParams();
    if (compareMode && compareTopic) {
      params.set("compare", compareTopic);
      if (selectedSources.length > 0) params.set("sources", selectedSources.join(","));
    } else if (showBookmarks) {
      params.set("view", "bookmarks");
    } else if (activeCategory !== "top") {
      params.set("category", activeCategory);
    }
    const newUrl = params.toString() ? `/news?${params.toString()}` : "/news";
    // Use history API directly to avoid triggering re-renders from router
    window.history.replaceState(null, "", newUrl);
  }, [activeCategory, showBookmarks, compareMode, compareTopic, selectedSources]);

  // Category switch with fade-out/fade-in
  const switchCategory = useCallback((catId: CategoryId) => {
    if (catId === activeCategory && !activeCustomTopic) return;
    setCategoryFading(true);
    setTimeout(() => {
      setActiveCategory(catId);
      setActiveCustomTopic(null);
      clearTopicSearch();
      setCategoryFading(false);
    }, 120);
  }, [activeCategory, activeCustomTopic, clearTopicSearch]);

  // Switch to a custom topic
  const switchToCustomTopic = useCallback((topic: CustomTopic) => {
    if (activeCustomTopic?.id === topic.id) return;
    setCategoryFading(true);
    setTimeout(() => {
      setActiveCustomTopic(topic);
      setCategoryFading(false);
      // Search using the first query (most specific)
      searchTopic(topic.searchQueries[0]);
    }, 120);
  }, [activeCustomTopic, searchTopic]);

  // Position the sliding indicator under the active pill
  const updateIndicator = useCallback(() => {
    const container = pillContainerRef.current;
    if (!container) return;
    const activeBtn = container.querySelector<HTMLButtonElement>("[data-active='true']");
    if (!activeBtn) { setIndicatorStyle(null); return; }
    const containerRect = container.getBoundingClientRect();
    const btnRect = activeBtn.getBoundingClientRect();
    setIndicatorStyle({
      left: btnRect.left - containerRect.left,
      width: btnRect.width,
    });
  }, []);

  useEffect(() => {
    updateIndicator();
  }, [activeCategory, activeCustomTopic, showBookmarks, searchMode, compareMode, updateIndicator]);

  // Memoized so the Cmd+K effect below can declare it instead of suppressing
  // exhaustive-deps. `clearCompare` is useCallback([])-stable in useCompare,
  // so this identity never changes and the listener still binds exactly once.
  const exitCompareMode = useCallback(() => {
    setCompareMode(false);
    setCompareInputValue("");
    clearCompare();
  }, [clearCompare]);

  // Cmd+K / Ctrl+K keyboard shortcut for search
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setSearchMode((prev) => {
          if (prev) clearTopicSearch();
          return !prev;
        });
        setShowBookmarks(false);
        exitCompareMode();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [clearTopicSearch, exitCompareMode]);

  // Fetch full bookmarked articles from DB when viewing bookmarks (signed in).
  // The key derives from view + user + bookmark set, so closing the view or
  // toggling a bookmark invalidates the last fetch; the list and the loading
  // flag then derive from whether the stored result matches the current key.
  const bookmarksKey = useMemo(
    () => (showBookmarks && userId ? Array.from(bookmarks).sort().join("\n") : null),
    [showBookmarks, userId, bookmarks]
  );
  const [bookmarkFetch, setBookmarkFetch] = useState<{ key: string; articles: Article[] } | null>(null);
  useEffect(() => {
    if (bookmarksKey === null) return;
    let cancelled = false;
    fetch("/api/bookmarks?full=1")
      .then((res) => (res.ok ? res.json() : Promise.reject(res.status)))
      .then((data: { articles: Article[] }) => {
        if (!cancelled) setBookmarkFetch({ key: bookmarksKey, articles: data.articles });
      })
      .catch((err) => {
        reportError("NewsAggregator.bookmarkedArticles", err);
        if (!cancelled) setBookmarkFetch({ key: bookmarksKey, articles: [] });
      });
    return () => { cancelled = true; };
  }, [bookmarksKey]);
  const bookmarkedArticles =
    bookmarkFetch !== null && bookmarkFetch.key === bookmarksKey ? bookmarkFetch.articles : NO_ARTICLES;
  const loadingBookmarks = bookmarksKey !== null && bookmarkFetch?.key !== bookmarksKey;

  const handleRefresh = async () => {
    setViewStartedAt(Date.now());
    if (activeCustomTopic) {
      searchTopic(activeCustomTopic.searchQueries[0]);
    } else {
      await loadCategory(activeCategory, true);
    }
    setRefreshed(true);
    setTimeout(() => setRefreshed(false), 2000);
  };

  const toggleSource = (key: string) => {
    setSelectedSources((prev) => {
      if (prev.includes(key)) return prev.filter((s) => s !== key);
      if (prev.length >= 5) return prev;
      return [...prev, key];
    });
  };

  const selectedLabels = selectedSources
    .map((key) => compareSources.find((s) => s.key === key)?.label ?? key)
    .join(", ");

  const startCompare = (topic: string, sources: string[]) => {
    setCompareEntry(null);
    setCompareMode(true);
    setShowBookmarks(false);
    setSearchMode(false);
    clearTopicSearch();
    setCompareInputValue(topic);
    if (userId) runCompare(topic, sources);
  };

  const prepareCompare = (topic: string, sourceNames: string[], category: CategoryId) => {
    const entry = compareStorySources(category, sourceNames, compareSources);
    clearCompare();
    setCompareEntry(entry);
    setSelectedSources(entry.selected);
    setCompareInputValue(topic);
    setCompareMode(true);
    setShowBookmarks(false);
    setSearchMode(false);
    clearTopicSearch();
    setSourcesExpanded(true);
  };

  const customTopicMode = !!activeCustomTopic;

  const currentArticles = useMemo((): Article[] => {
    if (searchMode || customTopicMode) {
      return topicArticles;
    }
    if (showBookmarks) {
      const pool = userId && bookmarkedArticles.length > 0
        ? bookmarkedArticles
        : Object.values(articles).flat();
      return selectSavedArticles(pool, bookmarks);
    }
    return articles[activeCategory] || [];
  }, [articles, activeCategory, showBookmarks, bookmarks, userId, bookmarkedArticles, searchMode, customTopicMode, topicArticles]);

  // Build feed items: stories + standalone articles, ranked by importance * recency
  const feedItems = useMemo((): FeedItem[] => {
    // Stories only apply to category view (not bookmarks/search/custom topics)
    if (searchMode || showBookmarks || customTopicMode) {
      return currentArticles.map((a) => ({ type: "article" as const, data: a }));
    }

    const categoryStories = stories[activeCategory] || [];
    const items: FeedItem[] = [
      ...categoryStories.map((s) => ({ type: "story" as const, data: s })),
      ...currentArticles.map((a) => ({ type: "article" as const, data: a })),
    ];

    // Rank by composite score: (importance | corroboration) * recency_decay
    // D48 grim dampener (mirrors GRIM_DAMPENER in lib/db.ts): low-importance
    // grim items rank as if ~12h older; importance 4-5 somber news and
    // untagged items are untouched — de-stack tabloid crime, never hide
    // major news.
    const GRIM_DAMPENER = 0.6;
    // Ranking v2 stage 1 (docs/RANKING_SIGNALS.md; constants mirror lib/db.ts):
    // stories score STORY_BASE + STORY_BOOST·ln(1 + outlets) — the same
    // saturating curve the SQL pool truncates under — times a small
    // cross-spectrum bonus per occupied L/C/R bucket beyond the first
    // (spectrumBuckets is derived at the API boundary from framings' AllSides
    // ratings).
    //
    // BOTH constants must match lib/db.ts exactly. They were (3, 0.8) until
    // 2026-08-11; the reasoning for (1, 2.0) — and why the base had to move
    // with the boost rather than the boost alone — is documented there.
    // Short version: STORY_BASE sets stories against standalone articles,
    // which score on the 1-5 importance scale, so raising only the boost
    // crowds articles out of the feed instead of ordering stories by coverage.
    const STORY_BASE = 1;
    // Stage 7 (mirrors lib/db.ts): corroboration multiplies significance
    // rather than replacing it. Centered on the observed mean story
    // importance (2.50) so the story/article mix #231 tuned is unchanged.
    const STORY_IMPORTANCE_CENTER = 2.5;
    // Stage 7 floor (mirrors STORY_FLOOR_MIN_IMPORTANCE in lib/db.ts): a
    // story never ranks below a member this important or better.
    const STORY_FLOOR_MIN_IMPORTANCE = 4;
    const STORY_BOOST = 2.0;
    const SPECTRUM_BOOST = 0.1;
    // Stage 4 (mirrors OPINION_DAMPENER in lib/db.ts): outlet-declared
    // opinion ranks x0.6 at any importance - op-eds are not top stories.
    const OPINION_DAMPENER = 0.6;
    // Stage 5: program episodes and briefs are containers, not stories.
    const ROUNDUP_DAMPENER = 0.4;
    // Stage 6 (mirrors lib/db.ts): 'top' is the front page, so
    // low-consequence items are held back there and nowhere else; and
    // non-news genres rank lower as standalone articles. Neither applies
    // to stories — corroboration is the story-level judgment, so a
    // feature or tabloid piece inside a multi-outlet story still shows
    // under "how this was covered".
    const LOW_IMPORTANCE_DAMPENER = 0.35;
    const NON_NEWS_DAMPENER = 0.5;
    // Age against the fetch timestamp, not wall clock — ranking must be a pure
    // function of the data snapshot, and the snapshot carries its own "now".
    const now = lastUpdated ? lastUpdated.getTime() : 0;
    function rankScore(item: FeedItem): number {
      const pubDate = item.data.publishedDate;
      // Clamp at 0: a future-dated article must not get decay > 1 and pin
      // itself above everything fresh. (No pubDate → flat 48h penalty; the
      // SQL side falls back to created_at instead, which the API doesn't expose.)
      const ageHours = pubDate ? Math.max(0, (now - new Date(pubDate).getTime()) / 3_600_000) : 48;
      const decay = Math.exp(-ageHours / 24);

      if (item.type === "story") {
        // Distinct OUTLETS, mirroring the pool's ORDER BY in lib/db.ts. These
        // two formulas must move together — v2 stage 1 exists because they
        // once disagreed, and the LIMIT 20 truncation then happened under an
        // order no reader ever saw.
        const sourceScore = STORY_BASE + STORY_BOOST * Math.log(1 + item.data.outletCount);
        // What the outlets covering it judged it to be. 18 outlets each
        // scoring a drowning a 2 is 18 votes for "minor", not one for
        // "major". Absent on an older payload → 1.0 (pre-stage-7 behavior).
        const storyImportance =
          (item.data.avgImportance ?? STORY_IMPORTANCE_CENTER) / STORY_IMPORTANCE_CENTER;
        // Floor (mirrors STORY_SIGNIFICANCE_SQL): the mean is right against
        // wire pickup but averages a single important article down, so a real
        // story diluted by minor co-members never ranks below that member.
        // Gated at 4 — an unconditional floor restores the single-outlet
        // leverage stage 7 removed. Applied to significance only, so the
        // dampeners below still bite.
        const maxImp = item.data.maxImportance ?? 0;
        const significance =
          maxImp >= STORY_FLOOR_MIN_IMPORTANCE
            ? Math.max(sourceScore * storyImportance, maxImp)
            : sourceScore * storyImportance;
        const spectrum = 1 + SPECTRUM_BOOST * Math.max(0, (item.data.spectrumBuckets ?? 1) - 1);
        // Corroboration is the story-level analog of importance: a
        // two-outlet grim story dampens, a five-outlet disaster does not.
        // This said `articleCount <= 2` while describing outlets, so one
        // outlet filing three pieces on a grim story lifted the dampener that
        // D48 put there. Now it counts what the comment always claimed.
        const damp = item.data.tone === "grim" && item.data.outletCount <= 2 ? GRIM_DAMPENER : 1;
        const opDamp = item.data.isOpinion ? OPINION_DAMPENER : 1;
        // Stage 2: a story is as decision-relevant as its most
        // civic-entity-dense member (mirrors CIVIC_BOOST_SQL layering).
        const civic = civicBoost(
          Math.max(0, ...item.data.articles.map((a) => weightedCivicLinks(a.entityLinks)))
        );
        return significance * decay * spectrum * damp * civic * opDamp;
      }
      const importance = item.data.importanceScore ?? 3;
      const damp = item.data.tone === "grim" && importance <= 3 ? GRIM_DAMPENER : 1;
      const opDamp = item.data.isOpinion ? OPINION_DAMPENER : 1;
      const roundDamp = item.data.isRoundup ? ROUNDUP_DAMPENER : 1;
      const lowDamp =
        activeCategory === "top" && importance <= 2 ? LOW_IMPORTANCE_DAMPENER : 1;
      const genreDamp = item.data.genre ? NON_NEWS_DAMPENER : 1;
      const civic = civicBoost(weightedCivicLinks(item.data.entityLinks));
      return importance * decay * damp * civic * opDamp * roundDamp * lowDamp * genreDamp;
    }

    items.sort((a, b) => rankScore(b) - rankScore(a));

    return items;
  }, [currentArticles, stories, activeCategory, searchMode, showBookmarks, customTopicMode, lastUpdated]);

  const categoryMode = !searchMode && !showBookmarks && !customTopicMode;
  const visibleFeedItems = useMemo(() => categoryMode
    ? selectLoadedFeed(feedItems, feedOrder, feedWindow, Math.max(viewStartedAt, lastUpdated?.getTime() ?? 0), feedFormat)
    : feedItems, [categoryMode, feedItems, feedOrder, feedWindow, feedFormat, lastUpdated, viewStartedAt]);
  const compareDraft = { topic: compareInputValue, sources: selectedSources };
  const draftReturnTo = compareDraftReturnTo(compareDraft, compareSources);
  const hasData = feedItems.length > 0;
  const activeCatLabel = CATEGORIES.find((c) => c.id === activeCategory)?.label;

  return (
    <div
      className="min-h-screen font-body"
      style={{
        background: "var(--surface-base)",
        color: "var(--text-primary)",
      }}
    >
      {/* ── Header ──────────────────────────────────── */}
      <header
        className="md:sticky top-0 z-50 border-b border-(--border)"
        style={{
          background: "var(--surface-overlay)",
          backdropFilter: "blur(20px) saturate(180%)",
          WebkitBackdropFilter: "blur(20px) saturate(180%)",
        }}
      >
        <div className="max-w-[1200px] mx-auto px-4 sm:px-6 lg:px-10 py-3.5 flex flex-wrap items-center justify-between gap-y-2">
          <div
            className="flex items-baseline gap-3 cursor-pointer"
            onClick={() => { setShowBookmarks(false); setSearchMode(false); clearTopicSearch(); exitCompareMode(); setActiveCustomTopic(null); setActiveCategory("top"); }}
          >
            <SiftLogo variant="full" size={28} />
            {/* Tagline hides under sm — at 390px the right cluster needs the space. */}
            <span className="hidden sm:inline text-[10px] font-bold tracking-widest uppercase text-(--accent) opacity-80">
              {COPY.header.tagline}
            </span>
          </div>

          <div className="flex w-full min-[375px]:w-auto items-center justify-between min-[375px]:justify-start gap-1.5 sm:gap-2">
            <Link href="/civic" className="hidden md:inline text-sm text-(--text-secondary) no-underline hover:text-(--accent) mr-2">Civic context</Link>
            <button
              onClick={() => { setShowBookmarks(!showBookmarks); setSearchMode(false); clearTopicSearch(); exitCompareMode(); }}
              aria-label={bookmarkCount > 0 ? `Bookmarks (${bookmarkCount})` : "Bookmarks"}
              className="flex items-center gap-1.5 h-9 px-2.5 sm:px-3.5 rounded-full text-sm font-semibold cursor-pointer transition-all duration-200 font-body"
              style={{
                background: showBookmarks ? "var(--accent)" : "transparent",
                border: `1px solid ${showBookmarks ? "var(--accent)" : "var(--border)"}`,
                color: showBookmarks ? "#fff" : "var(--text-secondary)",
              }}
            >
              {bookmarkCount > 0 ? `★ ${bookmarkCount}` : "★"}
            </button>

            <button
              onClick={() => {
                setSearchMode(!searchMode);
                setShowBookmarks(false);
                exitCompareMode();
                if (searchMode) clearTopicSearch();
              }}
              aria-label="Search topics"
              title="Search topics"
              className="flex items-center justify-center gap-1.5 h-9 w-9 sm:w-auto sm:px-3.5 rounded-full border text-base cursor-pointer transition-all duration-200"
              style={{
                background: searchMode ? "var(--accent)" : "transparent",
                color: searchMode ? "#fff" : "var(--text-secondary)",
                borderColor: searchMode ? "var(--accent)" : "var(--border)",
              }}
            >
              <span aria-hidden>⌕</span>
              <span className="hidden sm:inline font-body text-[13px] font-medium">
                {COPY.search.entry}
              </span>
            </button>

            <button
              onClick={() => {
                if (compareMode) {
                  exitCompareMode();
                } else {
                  setCompareMode(true);
                  setShowBookmarks(false);
                  setSearchMode(false);
                  clearTopicSearch();
                  setCompareEntry(null);
                  setSelectedSources([...(compareDefaults(activeCategory, compareSources))]);
                }
              }}
              aria-label="Compare coverage"
              title="Compare coverage"
              className="flex items-center justify-center gap-1.5 h-9 w-9 sm:w-auto sm:px-3.5 rounded-full border text-base cursor-pointer transition-all duration-200"
              style={{
                background: compareMode ? "var(--accent)" : "transparent",
                color: compareMode ? "#fff" : "var(--text-secondary)",
                borderColor: compareMode ? "var(--accent)" : "var(--border)",
              }}
            >
              <span aria-hidden>⇌</span>
              <span className="hidden sm:inline font-body text-[13px] font-medium">
                {COPY.compare.entry}
              </span>
            </button>

            <button
              onClick={handleRefresh}
              disabled={loading}
              aria-label="Refresh"
              className="flex items-center justify-center w-9 h-9 rounded-full border border-(--border) bg-transparent text-base transition-all duration-200"
              style={{
                cursor: loading ? "wait" : "pointer",
                opacity: loading ? 0.5 : 1,
                color: refreshed ? "var(--accent)" : "var(--text-secondary)",
              }}
            >
              <span className={loading ? "animate-sift-refresh inline-block" : "inline-block"}>
                {refreshed ? "✓" : loading ? "◆" : "↻"}
              </span>
            </button>

            {mounted && (
              <button
                onClick={toggleDark}
                aria-label={darkMode ? "Switch to light mode" : "Switch to dark mode"}
                title={
                  darkMode
                    ? `Switch to ${COPY.theme.newsprint}`
                    : `Switch to ${COPY.theme.lateEdition}`
                }
                className="flex items-center justify-center gap-1.5 h-9 w-9 sm:w-auto sm:px-3.5 rounded-full border border-(--border) bg-transparent text-(--text-secondary) text-base cursor-pointer transition-all duration-200"
              >
                <span aria-hidden>{darkMode ? "☀" : "☾"}</span>
                {/* The edition you'd switch to, named — same move as the
                    landing masthead, which had the personality /news lost. */}
                <span className="hidden sm:inline font-body text-[11px] uppercase tracking-wider">
                  {darkMode ? COPY.theme.newsprint : COPY.theme.lateEdition}
                </span>
              </button>
            )}

            {authSlot}
          </div>
        </div>

        {/* Category pills with sliding indicator */}
        {!showBookmarks && !searchMode && !compareMode && (
          <div className="max-w-[1200px] mx-auto relative">
            {/* Scroll fade indicators for mobile — a gradient from the page
                surface so the fade stays unmistakable over the pills. */}
            <div className="absolute left-0 top-0 bottom-0 w-8 z-10 pointer-events-none bg-linear-to-r from-(--surface-base) to-transparent md:hidden" />
            <div className="absolute right-0 top-0 bottom-0 w-8 z-10 pointer-events-none bg-linear-to-l from-(--surface-base) to-transparent md:hidden" />
          <div ref={pillContainerRef} className="px-4 sm:px-6 lg:px-10 pb-3 flex gap-1.5 overflow-x-auto relative scrollbar-none" style={{ scrollbarWidth: "none", msOverflowStyle: "none" }}>
            {CATEGORIES.map((cat) => {
              const active = activeCategory === cat.id && !activeCustomTopic;
              return (
                <button
                  key={cat.id}
                  data-active={active}
                  onClick={() => switchCategory(cat.id)}
                  className="flex items-center gap-1.5 px-4 py-1.5 rounded-full text-[13px] whitespace-nowrap cursor-pointer transition-all duration-200 font-body"
                  style={{
                    background: active ? "var(--accent)" : "transparent",
                    color: active ? "var(--text-on-accent)" : "var(--text-tertiary)",
                    border: "1px solid transparent",
                    fontWeight: active ? 700 : 500,
                  }}
                >
                  <span className="text-[10px]">{cat.icon}</span>
                  {cat.label}
                </button>
              );
            })}

            {/* Custom topic pills */}
            {customTopics.map((topic) => {
              const active = activeCustomTopic?.id === topic.id;
              const color = CUSTOM_TOPIC_COLORS[topic.colorIndex % CUSTOM_TOPIC_COLORS.length];
              return (
                <button
                  key={`custom-${topic.id}`}
                  data-active={active}
                  onClick={() => switchToCustomTopic(topic)}
                  className="flex items-center gap-1.5 px-4 py-1.5 rounded-full text-[13px] whitespace-nowrap cursor-pointer transition-all duration-200 font-body group relative"
                  style={{
                    background: active ? color.hex : "transparent",
                    color: active ? "#fff" : "var(--text-tertiary)",
                    border: active ? `1px solid ${color.hex}` : `1px solid rgba(${color.rgb}, 0.25)`,
                    fontWeight: active ? 700 : 500,
                  }}
                >
                  <span className="text-[10px]">{topic.icon}</span>
                  {topic.shortLabel}
                  <span
                    onClick={(e) => {
                      e.stopPropagation();
                      if (activeCustomTopic?.id === topic.id) {
                        setActiveCustomTopic(null);
                        clearTopicSearch();
                      }
                      // Undo-able removal: delay actual deletion by 3 seconds
                      if (pendingRemoval) {
                        clearTimeout(pendingRemoval.timer);
                        removeCustomTopic(pendingRemoval.topic.id);
                      }
                      const timer = setTimeout(() => {
                        removeCustomTopic(topic.id);
                        setPendingRemoval(null);
                      }, 3000);
                      setPendingRemoval({ topic, timer });
                    }}
                    className="text-[10px] opacity-0 group-hover:opacity-60 transition-opacity duration-150 ml-0.5 cursor-pointer"
                    style={{ color: active ? "#fff" : "var(--text-tertiary)" }}
                  >
                    &times;
                  </span>
                </button>
              );
            })}

            {/* Add topic button */}
            {canAddTopic && (
              <button
                onClick={() => setShowTopicModal(true)}
                className="flex items-center justify-center w-8 h-8 rounded-full text-sm cursor-pointer transition-all duration-200 shrink-0"
                style={{
                  background: "transparent",
                  border: "1px dashed var(--border)",
                  color: "var(--text-tertiary)",
                }}
                aria-label="Add custom topic"
              >
                +
              </button>
            )}

            {/* Sliding indicator under active pill */}
            {indicatorStyle && (
              <div
                className="absolute bottom-0 h-[2px] rounded-full"
                style={{
                  left: indicatorStyle.left,
                  width: indicatorStyle.width,
                  background: activeCustomTopic
                    ? CUSTOM_TOPIC_COLORS[activeCustomTopic.colorIndex % CUSTOM_TOPIC_COLORS.length].hex
                    : "var(--accent)",
                  transition: "left 0.3s cubic-bezier(0.16,1,0.3,1), width 0.3s cubic-bezier(0.16,1,0.3,1)",
                }}
              />
            )}
          </div>
          </div>
        )}

        {/* Topic search input */}
        {searchMode && (
          <TopicSearch
            onSearch={searchTopic}
            onClose={() => { setSearchMode(false); clearTopicSearch(); }}
            loading={topicLoading}
            matchQuality={matchQuality}
            fallbackUsed={fallbackUsed}
            resultCount={topicArticles.length}
          />
        )}

        {/* Compare input bar */}
        {compareMode && !compareComparison && !compareLoading && (
          <div className="max-w-[1200px] mx-auto px-4 sm:px-6 lg:px-10 pb-3">
            <form
              action={!userId ? "/sign-in" : undefined}
              method="get"
              onSubmit={(e) => {
                if (!draftReturnTo) { e.preventDefault(); return; }
                if (userId) {
                  e.preventDefault();
                  startCompare(compareInputValue.trim(), selectedSources);
                }
              }}
              className="flex items-center gap-2"
            >
              {!userId && draftReturnTo && <input type="hidden" name="redirect_url" value={draftReturnTo} />}
              <button
                type="button"
                onClick={exitCompareMode}
                aria-label="Exit compare"
                className="flex items-center justify-center w-9 h-9 rounded-full border border-(--border) bg-transparent text-(--text-secondary) text-base cursor-pointer transition-all duration-200 shrink-0"
              >
                &larr;
              </button>
              <div className="relative flex-1">
                <input
                  type="text"
                  value={compareInputValue}
                  onChange={(e) => setCompareInputValue(e.target.value)}
                  placeholder={COPY.compare.placeholder}
                  maxLength={200}
                  autoFocus={!compareEntry}
                  className={`w-full px-4 py-2 ${compareEntry ? "pr-28" : "pr-12"} rounded-full text-sm font-body transition-all duration-200 outline-hidden`}
                  style={{
                    background: "var(--surface-raised)",
                    border: "1px solid var(--border)",
                    color: "var(--text-primary)",
                  }}
                />
                <button
                  type="submit"
                  disabled={!draftReturnTo}
                  aria-label={userId ? "Compare" : "Sign in to compare your topic"}
                  title={userId ? "Compare coverage" : "Sign in to compare your topic"}
                  className={`absolute right-1 top-1/2 -translate-y-1/2 flex items-center justify-center ${compareEntry ? "px-3" : "w-8"} h-8 rounded-full text-sm cursor-pointer transition-all duration-200`}
                  style={{
                    background: compareInputValue.trim().length >= 3 ? "var(--accent)" : "transparent",
                    color: compareInputValue.trim().length >= 3 ? "#fff" : "var(--text-tertiary)",
                  }}
                >
                  {compareEntry ? (userId ? "Compare" : "Sign in") : "→"}
                </button>
              </div>
            </form>
            {compareEntry && <div role="status" className="mt-3 ml-11 text-xs text-(--text-secondary)">
              <p className="font-semibold text-(--text-primary)">Review outlets before comparing</p>
              <p className="mt-1">{compareEntry.reporting.length >= 2
                ? `${compareEntry.reporting.length} outlets report on this story.${compareEntry.reporting.length > 5 ? " Five are selected; you can swap them below." : " They are preselected below."}`
                : compareEntry.reporting.length === 1
                  ? "The reporting outlet is preselected with suggestions for this story’s category. Suggested coverage will be checked when you run Compare."
                  : "Choose outlets to search. Suggestions use this story’s category; their coverage will be checked when you run Compare."}</p>
              {compareEntry.unavailable.length > 0 && <p className="mt-1">Not available in Compare: {compareEntry.unavailable.join(", ")}.</p>}
            </div>}
            <div className="mt-2 ml-11">
              <button
                type="button"
                onClick={() => setSourcesExpanded(!sourcesExpanded)}
                className="text-xs text-(--text-tertiary) cursor-pointer bg-transparent border-none p-0 transition-colors duration-200"
                style={{ color: sourcesExpanded ? "var(--accent)" : undefined }}
              >
                {COPY.compare.comparing(selectedLabels)} {sourcesExpanded ? "▴" : "▾"}
              </button>
              {sourcesExpanded && (
                <div role="group" aria-label="Choose up to five outlets" className="flex max-h-[50vh] overflow-y-auto flex-wrap gap-1.5 mt-2 py-1 animate-fade-slide-in">
                  {compareSources.map((source) => {
                    const isSelected = selectedSources.includes(source.key);
                    const atMax = selectedSources.length >= 5;
                    const disabled = !isSelected && atMax;
                    return (
                      <button
                        key={source.key}
                        type="button"
                        onClick={() => !disabled && toggleSource(source.key)}
                        aria-pressed={isSelected}
                        aria-disabled={disabled || undefined}
                        tabIndex={disabled ? -1 : undefined}
                        className="px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer transition-all duration-200 border"
                        style={{
                          background: isSelected ? "var(--accent)" : "transparent",
                          color: isSelected ? "#fff" : disabled ? "var(--text-tertiary)" : "var(--text-secondary)",
                          borderColor: isSelected ? "var(--accent)" : "var(--border)",
                          opacity: disabled ? 0.4 : 1,
                          cursor: disabled ? "not-allowed" : "pointer",
                        }}
                      >
                        {source.label}
                      </button>
                    );
                  })}
                  <span className="text-[10px] text-(--text-tertiary) self-center ml-1">
                    {selectedSources.length}/5
                  </span>
                </div>
              )}
            </div>
          </div>
        )}
      </header>

      {/* Screen reader status announcements */}
      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {loading && !hasData && "Loading articles..."}
        {topicLoading && "Searching for articles..."}
        {compareLoading && "Comparing coverage across sources..."}
        {error && `Error: ${error}`}
        {topicError && `Search error: ${topicError}`}
        {compareError && `Comparison error: ${compareError}`}
        {!loading && !topicLoading && hasData && `${visibleFeedItems.length} stories in this view`}
      </div>

      {/* ── Main ────────────────────────────────────── */}
      <main id="main-content" className="max-w-[1200px] mx-auto px-4 sm:px-6 lg:px-10 pt-4 sm:pt-7 pb-20">
        {/* First-run pointer — browse mode only, self-dismissing. */}
        {!compareMode && !searchMode && !showBookmarks && <CoachStrip />}

        {/* Compare mode */}
        {compareMode ? (
          <>
            {/* Compare loading — staged progress instead of a bare spinner.
                The stage lines track the workflow's real shape on elapsed
                time; the source chips shimmer as a set (no per-source
                checkmarks until the streaming path can make them true). */}
            {compareLoading && (
              <div className="text-center py-20 px-5 animate-fade-slide-in">
                <div className="text-4xl mb-5 animate-sift-refresh inline-block text-(--accent)">◆</div>
                <p className="text-base font-semibold text-(--text-secondary)" aria-live="polite">
                  {compareStage === 0
                    ? COPY.compare.stageSearch(selectedSources.length)
                    : compareStage === 1
                      ? COPY.compare.stageClaims
                      : COPY.compare.stageSummary}
                </p>
                <div className="flex flex-wrap justify-center gap-1.5 mt-5 max-w-[560px] mx-auto">
                  {selectedSources.map((key) => {
                    const label = compareSources.find((s) => s.key === key)?.label ?? key;
                    // On the SSE path each chip settles the moment its outlet
                    // finishes — real progress, not simulated. On the JSON
                    // fallback sourcesDone stays empty and all chips shimmer.
                    const done = compareSourcesDone.find((d) => d.source === key);
                    return (
                      <span
                        key={key}
                        className={`px-2.5 py-1 rounded-full text-[11px] font-medium border ${
                          done
                            ? done.found
                              ? "border-(--accent) text-(--text-secondary)"
                              : "border-(--border) text-(--text-tertiary) opacity-50"
                            : "border-(--border) text-(--text-tertiary) animate-shimmer"
                        }`}
                      >
                        {done ? (done.found ? "✓ " : "— ") : ""}
                        {label}
                      </span>
                    );
                  })}
                </div>
                {compareSlow && (
                  <p className="text-sm mt-4 text-(--text-tertiary) animate-fade-slide-in">
                    {COPY.compare.slow}
                  </p>
                )}
              </div>
            )}

            {/* Compare error. The 401 wall shows the daily example when one
                exists — the visitor came to see a comparison, so show them a
                real one, dated, with sign-in as the next step. */}
            {compareError && !compareLoading && (
              compareError === "Unauthorized" ? (
                dailyExample ? (
                  <DailyExampleBlock
                    example={dailyExample}
                    onCompareAnother={startCompare}
                    onClose={exitCompareMode}
                    selectedSources={selectedSources}
                    onToggleSource={toggleSource}
                    draft={compareDraft}
                  />
                ) : <CoveragePreview stories={stories[activeCategory] || []} draft={compareDraft} />
              ) : (
                <ErrorState
                  title={COPY.compare.errorTitle}
                  message={compareError}
                  onRetry={() => compareTopic && runCompare(compareTopic, selectedSources)}
                />
              )
            )}

            {/* Compare results */}
            {compareComparison && !compareLoading && (
              <CompareView
                analyticsRequestId={compareRequestId ?? undefined}
                topic={compareTopic!}
                comparison={compareComparison}
                sourcesChecked={compareAnalyzedSources}
                provenance={compareProvenance}
                claims={compareClaims}
                durationMs={compareDuration!}
                onCompareAnother={startCompare}
                onClose={exitCompareMode}
                selectedSources={selectedSources}
                onToggleSource={toggleSource}
              />
            )}

            {/* Compare empty state (input shown, no results yet). Signed-out
                visitors get the daily example up front instead of typing a
                topic just to hit the sign-in wall. */}
            {!compareLoading && !compareError && !compareComparison && (
              !userId ? (dailyExample ? (
                <DailyExampleBlock
                  example={dailyExample}
                  onCompareAnother={startCompare}
                  onClose={exitCompareMode}
                  selectedSources={selectedSources}
                  onToggleSource={toggleSource}
                  draft={compareDraft}
                />
              ) : <CoveragePreview stories={stories[activeCategory] || []} draft={compareDraft} />) : (
                <EmptyState
                  title={COPY.compare.emptyTitle}
                  body={COPY.compare.emptyBody}
                />
              )
            )}
          </>
        ) : (
          <>
            {/* Section header */}
            <div className="flex flex-wrap justify-between items-end gap-x-4 gap-y-3 mb-3">
              <div>
                <h2 className="font-heading text-[22px] font-bold text-(--text-primary) tracking-tight">
                  {searchMode
                    ? (topicQuery ? COPY.search.resultsFor(topicQuery) : COPY.articles.searchTopics)
                    : showBookmarks
                      ? COPY.bookmarks.title
                      : activeCustomTopic
                        ? `${activeCustomTopic.icon} ${activeCustomTopic.shortLabel}`
                        : activeCatLabel}
                </h2>
                {(searchMode || customTopicMode) && keywordOnly && (
                  <p role="status" className="text-xs mt-1 text-(--text-secondary)">
                    Searched stored headlines and summaries by keyword. AI search is temporarily unavailable.
                  </p>
                )}
                {activeCustomTopic && (
                  <p className="text-xs mt-1 text-(--text-tertiary)">
                    {activeCustomTopic.description}
                  </p>
                )}
                {lastUpdated && !showBookmarks && !searchMode && !customTopicMode && (
                  <p className="text-xs mt-1" style={{ color: refreshed ? "var(--accent)" : "var(--text-tertiary)" }}>
                    {refreshed ? "Feed checked just now" : `Feed checked ${timeAgo(lastUpdated.toISOString()).toLowerCase()}`}
                  </p>
                )}
              </div>
              {!categoryMode && hasData && <span className="text-xs text-(--text-secondary)">{feedItems.length} items</span>}
            </div>
            {categoryMode && <FeedControls order={feedOrder} window={feedWindow} format={feedFormat}
              total={feedItems.length} visible={visibleFeedItems.length}
              onOrder={setFeedOrder} onWindow={setFeedWindow} onFormat={setFeedFormat} />}
            {categoryMode && hasData && visibleFeedItems.length === 0 && <EmptyState title="No stories match these filters" body="Try another format or show all publication dates in this view." action={{ label: "Reset filters", onClick: () => { setFeedOrder("recommended"); setFeedWindow("all"); setFeedFormat("all"); } }} />}

            {/* Loading skeleton */}
            {(((searchMode || customTopicMode) ? topicLoading : loading) && !hasData && !((searchMode || customTopicMode) ? topicError : error)) && (
              <div>
                <div className="grid grid-cols-1 sm:grid-cols-[repeat(auto-fill,minmax(340px,1fr))] gap-4 sm:gap-5">
                  <SkeletonCard featured />
                  {[1, 2, 3, 4].map((i) => (
                    <SkeletonCard key={i} hasImage={i % 2 === 0} />
                  ))}
                </div>
                {((searchMode || customTopicMode) ? topicSlow : slow) && (
                  <p className="text-center mt-6 text-sm text-(--text-tertiary) animate-fade-slide-in">
                    {(searchMode || customTopicMode)
                      ? COPY.loading.slowTopic
                      : COPY.loading.slow}
                  </p>
                )}
              </div>
            )}

            {/* Error */}
            {((searchMode || customTopicMode) ? topicError : error) && !((searchMode || customTopicMode) ? topicLoading : loading) && !hasData && (
              <ErrorState
                message={((searchMode || customTopicMode) ? topicError : error) || COPY.error.body}
                onRetry={() =>
                  activeCustomTopic
                    ? searchTopic(activeCustomTopic.searchQueries[0])
                    : searchMode && topicQuery
                      ? searchTopic(topicQuery)
                      : loadCategory(activeCategory, true)
                }
              />
            )}

            {/* Bookmarks loading */}
            {showBookmarks && loadingBookmarks && !hasData && (
              <div className="grid grid-cols-1 sm:grid-cols-[repeat(auto-fill,minmax(340px,1fr))] gap-4 sm:gap-5">
                {[1, 2, 3].map((i) => (
                  <SkeletonCard key={i} />
                ))}
              </div>
            )}

            {/* Empty bookmarks */}
            {showBookmarks && !hasData && !loading && !loadingBookmarks && (
              <EmptyState
                title={COPY.bookmarks.emptyTitle}
                body={COPY.bookmarks.emptyBody}
              />
            )}

            {/* Empty custom topic results */}
            {customTopicMode && !topicLoading && !topicError && !hasData && (
              <EmptyState
                title={COPY.articles.emptyTitle}
                body={COPY.articles.emptyBody}
              />
            )}

            {/* Empty search results */}
            {searchMode && !customTopicMode && !topicLoading && !topicError && !hasData && topicQuery && (
              <EmptyState
                title={COPY.searchEmpty.title}
                body={COPY.searchEmpty.body}
                action={{ label: COPY.searchEmpty.button, onClick: () => { setSearchMode(false); clearTopicSearch(); } }}
              />
            )}

            {/* Feed grid — fades on category switch */}
            {hasData && (
              <UsageView name="feed_viewed" viewKey={`${activeCategory}:${showBookmarks}:${searchMode}:${activeCustomTopic?.id ?? ""}`}
                properties={{ surface: showBookmarks ? "bookmarks" : searchMode ? "search" : customTopicMode ? "custom_topic" : "feed" }}>
              <div
                className="grid grid-cols-1 sm:grid-cols-[repeat(auto-fill,minmax(340px,1fr))] items-start gap-4 sm:gap-5"
                style={{
                  transition: "opacity 0.12s ease-out, transform 0.12s ease-out",
                  opacity: categoryFading ? 0 : 1,
                  transform: categoryFading ? "translateY(4px)" : "translateY(0)",
                }}
              >
                {visibleFeedItems.map((item, i) =>
                  item.type === "story" ? (
                    <StoryCard
                      key={`story-${item.data.id}`}
                      story={item.data}
                      featured={i === 0 && !showBookmarks && !searchMode && !customTopicMode}
                      onBookmark={toggleBookmark}
                      bookmarks={bookmarks}
                      index={i}
                      onCompare={prepareCompare}
                    />
                  ) : (
                    <ArticleCard
                      key={item.data.id}
                      article={item.data}
                      featured={i === 0 && !showBookmarks && !searchMode && !customTopicMode}
                      onBookmark={toggleBookmark}
                      isBookmarked={bookmarks.has(item.data.id)}
                      index={i}
                      onCompare={prepareCompare}
                    />
                  )
                )}
              </div>
              </UsageView>
            )}

            {/* Loading toast for refresh */}
            {loading && hasData && (
              <div role="status" className="fixed bottom-8 left-1/2 -translate-x-1/2 bg-(--surface-raised) border border-(--border) rounded-full px-6 py-2.5 text-sm font-semibold text-(--text-secondary) flex items-center gap-2.5 shadow-lg z-50 animate-fade-slide-in">
                <span className="animate-sift-refresh inline-block text-(--accent)">◆</span>
                {COPY.loading.refresh}
              </div>
            )}

            {/* Undo toast for topic removal */}
            {pendingRemoval && (
              <div className="fixed bottom-8 left-1/2 -translate-x-1/2 bg-(--surface-raised) border border-(--border) rounded-full px-6 py-2.5 text-sm font-semibold text-(--text-secondary) flex items-center gap-3 shadow-lg z-50 animate-fade-slide-in">
                <span>Removed &ldquo;{pendingRemoval.topic.shortLabel}&rdquo;</span>
                <button
                  onClick={() => {
                    clearTimeout(pendingRemoval.timer);
                    setPendingRemoval(null);
                  }}
                  className="bg-transparent border-none p-0 cursor-pointer text-sm font-bold transition-colors duration-200"
                  style={{ color: "var(--accent)" }}
                >
                  Undo
                </button>
              </div>
            )}
          </>
        )}
      </main>

      {/* ── Topic Modal ─────────────────────────────── */}
      {showTopicModal && (
        <TopicModal
          onClose={() => setShowTopicModal(false)}
          onAdd={(topic) => {
            addCustomTopic(topic);
            setShowTopicModal(false);
            // Switch to the new topic immediately
            setTimeout(() => switchToCustomTopic(topic), 150);
          }}
          existingTopics={customTopics}
          colorIndex={customTopics.length}
        />
      )}

      {/* ── Footer ──────────────────────────────────── */}
      <footer className="border-t border-(--border) py-6 px-6 text-center text-xs text-(--text-tertiary) max-w-[1200px] mx-auto">
        <SiftLogo variant="full" size={18} />
        <span className="mx-2">&mdash;</span>{COPY.footer.main()}
        <div className="mt-3 flex flex-wrap items-center justify-center gap-x-3 gap-y-1.5">
          {COPY.footer.explore.map((link, i) => (
            <span key={link.href} className="inline-flex items-center gap-3">
              {i > 0 && <span aria-hidden className="opacity-30">&middot;</span>}
              <a
                href={link.href}
                className="text-(--text-secondary) no-underline hover:text-(--accent) transition-colors"
              >
                {link.label}
              </a>
            </span>
          ))}
        </div>
        <div className="mt-2 flex items-center justify-center gap-3">
          <a href="/privacy" className="text-(--text-tertiary) no-underline hover:text-(--text-secondary) transition-colors">Privacy</a>
          <span className="opacity-30">&middot;</span>
          <a href="/terms" className="text-(--text-tertiary) no-underline hover:text-(--text-secondary) transition-colors">Terms</a>
        </div>
      </footer>
    </div>
  );
}

// ─── Daily example block ────────────────────────────────

/**
 * The anonymous daily compare example: a dated banner over the real result.
 * Signed-out visitors see this instead of a wall — the actual product's
 * stored output, labeled with its full generation date, with sign-in as the
 * next step rather than the price of entry.
 */
function DailyExampleBlock({
  example,
  onCompareAnother,
  onClose,
  selectedSources,
  onToggleSource,
  draft,
}: {
  example: DailyCompareExample;
  draft: CompareDraft;
  onCompareAnother: (topic: string, sources: string[]) => void;
  onClose: () => void;
  selectedSources: string[];
  onToggleSource: (key: string) => void;
}) {
  const compareSources = useCompareSources();
  const signInHref = compareDraftSignInHref(draft.topic.trim() ? draft : { topic: example.topic, sources: selectedSources }, compareSources);
  return (
    <div className="animate-fade-slide-in">
      <div className="mb-5 rounded-[12px] border border-(--border) bg-(--surface-raised) px-4 py-3 text-sm">
        <span className="font-semibold text-(--text-primary)">
          {COPY.compare.dailyTitle}
        </span>{" "}
        <span className="text-(--text-secondary)">
          {COPY.compare.dailyBody(`${comparisonDate(example.generatedAt)} (UTC)`)}
        </span>{" "}
        {signInHref ? <Link
          href={signInHref}
          className="text-(--accent) no-underline hover:underline whitespace-nowrap"
        >
          {COPY.compare.dailySignIn} &rarr;
        </Link> : <span className="text-(--text-secondary)">Enter a topic of 3–200 characters and select two to five outlets above to continue.</span>}
      </div>
      <CompareView
        analyticsContentId={`daily:${example.generatedAt}`}
        topic={example.topic}
        comparison={example.comparison}
        sourcesChecked={example.sources_checked}
        provenance={comparisonProvenance(example)}
        generatedAt={example.generatedAt}
        claims={example.claims}
        durationMs={example.duration_ms}
        onCompareAnother={onCompareAnother}
        onClose={onClose}
        selectedSources={selectedSources}
        onToggleSource={onToggleSource}
      />
    </div>
  );
}
