import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { ArrowLeft, Info } from '@phosphor-icons/react';
import { parseMinimumAnnualSalary } from '@open-vacancy-radar/vacancy-engine/salary';
import type { CandidateProfile, GlobalRemoteReport, SearchPlan } from '@open-vacancy-radar/vacancy-engine';
import emptySearchIllustration from '../../../assets/illustrations/empty-search.svg?no-inline';
import type { ApplicationAttemptRecord, PostingLivenessView, SavedJobInput, VacancyEngineStatus } from '../../window.js';
import { discoveryProviderLabel } from '../../discovery-provider-labels.js';
import { CvAssistant, type VacancyLead } from '../cv/index.js';
import { describeError } from '../cv/useAgentRun.js';
import type { SelectedVacancy } from '../letters/index.js';
import {
  EmptyState,
  ErrorBanner,
  ResizeHandle,
  UndoToast,
  WarningBanner,
  clampWidth,
  useAnnounce,
  useStoredWidth,
} from '../shell/index.js';
import { ApplyWorkspace } from '../applications/ApplyWorkspace.js';
import { restoreSkippedAttempt, SKIP_UNDO_MS } from '../applications/skip-undo.js';
import {
  SCAN_FAILED_ANNOUNCEMENT,
  SCAN_STARTED_ANNOUNCEMENT,
  progressAnnouncement,
  scanFinishedAnnouncement,
} from './scan-announcements.js';
import { SearchFilterBar } from './SearchFilterBar.js';
import { Dialog } from '../shell/Dialog.js';
import { ScanProgressPanel, useScanStatus } from './ScanProgressPanel.js';
import { useElementWidth } from './useElementWidth.js';
import { publishEngineHealth } from '../../engine-health.js';
import { SearchResultList } from './SearchResultList.js';
import { summarizeSourceCoverage } from './source-coverage.js';
import { describeAiIntentProvenance } from './ai-intent-provenance.js';
import { describeSearchPlanDiagnostics, searchPlanCoverageNotice, searchPlanStatusNotice } from './search-plan-view.js';
import { unreadablePlanHeading } from '../profile/SearchPlanEditor.js';
import { describeAiWebSearchFailure } from './ai-web-search-notice.js';
import { activeProviderLimit, recordProviderLimit } from '../../provider-limits.js';
import { redactDiagnosticsText } from '../shell/redact-diagnostics.js';
import { ProfileEditDialog } from '../profile/ProfileEditDialog.js';
import { RankingSummary } from '../profile/RankingSummary.js';
import { createSearchSessionState, type SearchSessionState } from './search-session.js';
import { VacancyDetail, type PrepareState, type SaveState } from './VacancyDetail.js';
import {
  DEFAULT_FILTERS,
  browseAllViewFilters,
  buildSearchResultIndex,
  dedupeResultsByKey,
  describeReportSummary,
  duplicateResultKeys,
  employmentOptions,
  filterSearchResultIndex,
  isWebUrl,
  reportSearchContext,
  withReportQueryAlternatives,
  salaryCounts,
  sortSearchResultIndex,
  sourceOptions,
  toPartialResults,
  toWorldwideResults,
  type SearchFilters,
  type SearchResult,
} from './results.js';

type EngineState = 'checking' | 'ready' | 'unavailable';

/** How many rows the results list shows per page. A loaded report can carry thousands of
 * vacancies (a worldwide scan easily clears 1000+), and rendering all of them at once with no
 * pagination is both a real DOM-size performance problem and a "where did the rest go" UX gap. */
const PAGE_SIZE = 25;

const SALARY_NOTE = 'Salary shown only where advertised';
const BROWSE_ALL_RESULT_CAP = 5_000;
/** A Claude limit with no reset time is not recorded from a report older than its usage window. */
const UNTIMED_LIMIT_MAX_AGE_MS = 5 * 60 * 60 * 1000;

function useSearchSessionField<K extends keyof SearchSessionState>(
  session: SearchSessionState,
  setSession: Dispatch<SetStateAction<SearchSessionState>>,
  key: K,
): [SearchSessionState[K], Dispatch<SetStateAction<SearchSessionState[K]>>] {
  const setValue = useCallback<Dispatch<SetStateAction<SearchSessionState[K]>>>(
    (action) => {
      setSession((current) => {
        const previous = current[key];
        const next = typeof action === 'function'
          ? (action as (value: SearchSessionState[K]) => SearchSessionState[K])(previous)
          : action;
        return Object.is(previous, next) ? current : { ...current, [key]: next };
      });
    },
    [key, setSession],
  );
  return [session[key], setValue];
}

/**
 * `SearchResult` → `VacancyLead`, the shape the CV assistant's prompt builders take.
 *
 * The normalisation in `results.ts` already assembles this, because only it knows which fields the
 * report genuinely carries. `description` is the posting text the discovery result holds, or null
 * when the source had none; the CV workspace shows that state and lets the candidate paste the
 * posting. `requirements` stays absent because the discovery audit carries no separate list.
 */
export function toVacancyLead(result: SearchResult): VacancyLead {
  return result.lead;
}

/**
 * `SearchResult` → `SelectedVacancy`, for the "Generate Letter" handoff to the Letters page.
 *
 * `SelectedVacancy` is `VacancyLead` plus the discovery `key` (see components/letters/types.ts),
 * so this is `toVacancyLead` with that one extra field attached. The posting text and its origin
 * are left off: they belong to the CV workspace's tailoring case (#419), and the letters flow keeps
 * the inputs it always had.
 */
export function selectedVacancyFor(result: SearchResult): SelectedVacancy {
  const { description: _description, jdOrigin: _jdOrigin, ...lead } = result.lead;
  return { ...lead, key: result.key };
}

/**
 * `SearchResult` → the `savedJobs` row input.
 *
 * `verification` stores the label the search page itself showed, so an unmatched row is saved as
 * "Not available for this vacancy" (or, for a best-effort sponsor match, that match's own label)
 * rather than as an empty (and later re-readable as "unverified") cell. `matchPercent` takes the
 * deterministic relevance score (a real 0-100 figure against the engine's configured candidate
 * profile) and stays null when scoring didn't run for this vacancy. It is not a comparison against
 * any CV in the library; the only real CV comparison in this app is the on-demand gap analysis.
 * `arrangement` seeds from the discovery result's own `employmentType`, staying null when the
 * source carried none -- `SavedJobDrawer`'s manual edit is the only thing that writes it after
 * that, so this is a one-time save-time default, never re-applied over a user's own value.
 */
export function savedJobInputFor(result: SearchResult): SavedJobInput {
  return {
    role: result.title,
    company: result.company,
    location: result.location ?? '',
    vacancyKey: result.key,
    salary: result.salary,
    arrangement: result.employmentType,
    verification: result.verification.label,
    matchPercent: result.profileScore,
    // The renderer refuses to link a non-http(s) URL, so it must not persist one either.
    sourceUrl: isWebUrl(result.url) ? result.url : null,
    status: 'considering',
  };
}

/**
 * Shown instead of the "No search yet" empty state while a scan/hydration is actually in flight
 * with no report loaded yet: a static illustration sitting still under a spinner banner for up to
 * a couple of minutes reads as frozen, not "working". Mimics the real two-pane layout's shape
 * (row list + detail cards) so the page doesn't visibly jump once real content replaces it.
 */
function SearchLoadingSkeleton() {
  return (
    <div className="mt-3 flex min-h-0 flex-1 flex-col px-6 lg:flex-row lg:px-0" aria-hidden="true">
      <div className="flex flex-none flex-col border-base-300 lg:w-2/5 lg:min-w-80 lg:max-w-md lg:border-r">
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="ovr-row space-y-2 border-b border-base-300 px-4">
            <div className="skeleton h-4 w-3/4" />
            <div className="skeleton h-3 w-1/2" />
            <div className="skeleton h-3 w-2/3" />
          </div>
        ))}
      </div>
      <div className="min-w-0 flex-1 space-y-4 px-6 py-5">
        <div className="skeleton h-6 w-1/3" />
        <div className="skeleton h-4 w-1/4" />
        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
          <div className="skeleton h-24" />
          <div className="skeleton h-24" />
          <div className="skeleton h-24" />
        </div>
        <div className="skeleton h-32 w-full" />
      </div>
    </div>
  );
}

/**
 * Top-level Search screen: a client-side filter bar over the worldwide/remote scan pipeline, a
 * results list and a detail pane.
 *
 * The lifecycle rule is hydrate-then-optionally-scan: opening the page reads whatever report the
 * pipeline last produced and never starts a network scan on its own. Scanning hits real external
 * feeds and can take a couple of minutes, so it is always something the user asked for.
 *
 * Role, location, and employment controls are draft scan criteria. A successful scan installs
 * their snapshot with its report; failure leaves the prior applied criteria intact. Result-only
 * refinements such as source and posted date filter the loaded report immediately.
 */
export interface SearchPageProps {
  onOpenSearchProfile?: () => void;
  onSavedJobsChanged?: () => void;
  /** Hands an application to the letter generator; App brings the person back to this workspace. */
  onGenerateLetter?: (vacancy: SelectedVacancy, attemptId: string) => void;
  /** Shows an application that already finished in the Applications history view (#657), which
   * carries its documents, details and recovery actions. Search has no history view of its own. */
  onViewFinishedAttempt?: (attemptId: string) => void;
  preferredSelectedKey?: string | null;
  session?: SearchSessionState;
  onSessionChange?: Dispatch<SetStateAction<SearchSessionState>>;
  /** Set once when Welcome closes with a target role: fills the field and focuses its Search button. Never starts a scan. */
  handoff?: { role: string; id: number } | null;
  /** The automatic company list download (#637): shown as one short line only after it failed. */
  companyList?: { failed: boolean; retrying: boolean; retry: () => void };
}

/** Below this much width for the page itself, the list and the detail take turns instead of
 * sharing the row (#451). The width is the page's own, measured after the sidebar, so a 936px
 * window with the rail still splits and a 1000px window with the full sidebar does not. */
const SINGLE_PANE_BELOW_PX = 900;

/** Split layout: the results list's width bounds. The detail pane always keeps at least
 * `DETAIL_MIN_PX`, so neither pane can be dragged into a sliver. */
const LIST_MIN_PX = 320;
const LIST_MAX_PX = 960;
const DETAIL_MIN_PX = 420;
const LIST_WIDTH_KEY = 'ovr.layout.searchListWidth.v1';
const RESULT_LIST_ID = 'ovr-search-result-list';

/** The part of the session that belongs to one list view (the live scan's, or a loaded report's). */
type ListViewState = Pick<SearchSessionState, 'page' | 'selectedKey' | 'listScrollTop' | 'detailScrollTop' | 'assistantForKey'>;
const EMPTY_LIST_VIEW: ListViewState = { page: 0, selectedKey: null, listScrollTop: 0, detailScrollTop: 0, assistantForKey: null };
function pickListView({ page, selectedKey, listScrollTop, detailScrollTop, assistantForKey }: SearchSessionState): ListViewState {
  return { page, selectedKey, listScrollTop, detailScrollTop, assistantForKey };
}

/** The list's width until the person drags it: 40% of the page up to 448px on ordinary windows (the
 * old fixed `w-2/5 max-w-md`), growing to a quarter of the page on ultrawide ones. */
function defaultListWidth(pageWidth: number): number {
  return Math.min(pageWidth * 0.4, Math.max(448, pageWidth * 0.25));
}

/** Remembered per app install: whether searches also use the approved plan titles (#686). Default off. */
const USE_SEARCH_PLAN_KEY = 'ovr.search.useSearchPlan';

function readUsePlanChoice(): boolean {
  try {
    return window.localStorage.getItem(USE_SEARCH_PLAN_KEY) === '1';
  } catch {
    return false;
  }
}

function writeUsePlanChoice(value: boolean): void {
  try {
    window.localStorage.setItem(USE_SEARCH_PLAN_KEY, value ? '1' : '0');
  } catch {
    // A storage failure only means the choice is not remembered; the switch still works for this session.
  }
}

export function SearchPage({
  onOpenSearchProfile,
  onSavedJobsChanged,
  onGenerateLetter,
  onViewFinishedAttempt,
  preferredSelectedKey = null,
  session: controlledSession,
  onSessionChange,
  handoff = null,
  companyList,
}: SearchPageProps = {}) {
  const [localSession, setLocalSession] = useState(createSearchSessionState);
  const session = controlledSession ?? localSession;
  const setSession = onSessionChange ?? setLocalSession;
  const [engineState, setEngineState] = useState<EngineState>('checking');
  const [engineError, setEngineError] = useState<string>();
  /** What the main process knows about an engine failure (#441): never SQL, never a path. */
  const [engineFailure, setEngineFailure] = useState<Partial<Pick<VacancyEngineStatus, 'category' | 'canRebuild' | 'details'>>>();
  const [rebuildingCache, setRebuildingCache] = useState(false);
  const [cacheNotice, setCacheNotice] = useState<string>();
  const [diagnosticsCopied, setDiagnosticsCopied] = useState(false);

  const [worldwideReport, setWorldwideReport] = useSearchSessionField(session, setSession, 'report');
  const [reportHydrated, setReportHydrated] = useSearchSessionField(session, setSession, 'reportHydrated');
  const [settingsHydrated, setSettingsHydrated] = useSearchSessionField(session, setSession, 'settingsHydrated');
  // Whether the stored report has already been read once. A pipeline that has never been run
  // legitimately answers `null`, so "did we ask?" cannot be inferred from the report state itself.
  const hasHydrated = useRef(reportHydrated);
  // Every hydration or scan completion owns one generation. A slower, older request may finish,
  // but it cannot replace state installed by the newer owner.
  const reportRequestGenerationRef = useRef(0);
  const hadPendingScanOnMountRef = useRef(session.pendingScanFilters !== null);
  // Settings hydration (the persisted default country) is async, so the user can already have
  // changed the country filter by the time it lands. Restoring the persisted default at that point
  // would clobber a selection the user already made, so hydration only ever writes the filter if
  // the user hasn't touched it yet.
  const hasEditedLocationRef = useRef(false);
  // Same rule for the role field: a delayed report load must not overwrite what the user typed.
  const hasEditedQueryRef = useRef(false);

  // `filters` is editable form state; `appliedFilters` drives the current report. Local-only
  // refinements sync immediately, while scan criteria commit with a successful report.
  const [filters, setFilters] = useSearchSessionField(session, setSession, 'filters');
  const [appliedFilters, setAppliedFilters] = useSearchSessionField(session, setSession, 'appliedFilters');
  const [pendingScanFilters, setPendingScanFilters] = useSearchSessionField(session, setSession, 'pendingScanFilters');

  useEffect(() => {
    if (settingsHydrated) return;
    let cancelled = false;
    void window.workspace
      .getSettings()
      .then((settings) => {
        if (cancelled) return;
        // Mirrors Settings' own "Default search location" selector: a persisted country pre-fills
        // the same country filter this page's own selector writes to, so opening the page for the
        // first time already reflects that choice.
        if (!hasEditedLocationRef.current && settings.defaultLocation) {
          setFilters((current) => ({ ...current, country: settings.defaultLocation }));
          setAppliedFilters((current) => ({ ...current, country: settings.defaultLocation }));
        }
        setSettingsHydrated(true);
      })
      .catch(() => {
        // default filters (already applied) stand
        if (!cancelled) setSettingsHydrated(true);
      });
    return () => {
      cancelled = true;
    };
  }, [setAppliedFilters, setFilters, setSettingsHydrated, settingsHydrated]);

  const [hydrating, setHydrating] = useState(true);
  const [loadError, setLoadError] = useState<string>();
  const rootRef = useRef<HTMLDivElement>(null);
  const pageWidth = useElementWidth(rootRef);
  /** True when the page is too narrow for two panes (#451). `null` width (not measured) reads as wide. */
  const singlePane = pageWidth !== null && pageWidth < SINGLE_PANE_BELOW_PX;
  const [storedListWidth, setStoredListWidth] = useStoredWidth(LIST_WIDTH_KEY);
  // Only a measured split page gets a resizable list; unmeasured or single-pane keeps the CSS width.
  const listMaxPx = pageWidth === null ? LIST_MAX_PX : Math.min(LIST_MAX_PX, pageWidth - DETAIL_MIN_PX);
  const listWidth =
    pageWidth === null || singlePane
      ? undefined
      : clampWidth(storedListWidth ?? defaultListWidth(pageWidth), LIST_MIN_PX, listMaxPx);
  /** In the single-pane flow, which pane is showing. The selected vacancy survives either. */
  const [paneView, setPaneView] = useState<'list' | 'detail'>('list');
  /** Where focus goes after the next pane change: the detail heading on select, the row on Back. */
  const paneFocusRef = useRef<'detail' | 'row' | null>(null);
  const [scanning, setScanning] = useState(false);
  /** A stop was requested for the running scan and it has not wound down yet (#459). */
  const [stopping, setStopping] = useState(false);
  const stopRequestedRef = useRef(false);
  const [stopNotice, setStopNotice] = useState<string>();
  const [zeroMatchNotice, setZeroMatchNotice] = useState<{ checked: number; keptPrevious: boolean }>();
  const [scanError, setScanError] = useState<string>();
  const [scanGuard, setScanGuard] = useState<string>();
  const [confirmBrowseAll, setConfirmBrowseAll] = useState(false);
  // User opt-out from the live view during an active rescan that already has a saved report loaded
  // (issue #364): reset to `false` -- i.e. default to live -- at the start of every scan, so a fresh
  // rescan always shows its own progress first, with an explicit way back to the saved report.
  const [viewingSaved, setViewingSaved] = useState(false);
  const [searchProfile, setSearchProfile] = useState<CandidateProfile | null>(null);
  const [searchProfileError, setSearchProfileError] = useState<string>();
  /** The "What you are looking for" form, opened in place from the Ranking line and the profile prompts. */
  const [profileEditorOpen, setProfileEditorOpen] = useState(false);
  const [profileRevision, setProfileRevision] = useState(0);
  // Issue #398 Phase 1: a plain, un-persisted scan-time toggle -- deliberately not part of
  // `SearchFilters`/the session-restore machinery those other fields use (see `SearchFilterBar`'s
  // own doc comment on this prop): it is a one-off request option for the next scan, not a
  // client-side result refinement or something worth restoring across a remount.
  const [aiWebDiscovery, setAiWebDiscovery] = useState(false);
  // Issue #686: the person's approved search plan, read from the saved file. It is only a hint for the
  // next scan: the main process takes the authoritative copy when the run starts. The switch is OFF until
  // the person turns it on, and their choice is remembered, so approving titles never silently widens an
  // unrelated search. An unreadable plan is said out loud instead of quietly offering no switch.
  const [searchPlan, setSearchPlan] = useState<SearchPlan | null>(null);
  const [planUnreadable, setPlanUnreadable] = useState<string | null>(null);
  const [usePlanChoice, setUsePlanChoice] = useState<boolean>(() => readUsePlanChoice());

  useEffect(() => {
    let cancelled = false;
    if (!('vacancyRadar' in window) || typeof window.vacancyRadar.getSearchPlan !== 'function') return;
    void window.vacancyRadar
      .getSearchPlan()
      .then((loaded) => {
        if (cancelled) return;
        if (loaded.status === 'ok') {
          setSearchPlan(loaded.plan);
          setPlanUnreadable(null);
        } else {
          setSearchPlan(null);
          setPlanUnreadable(`${unreadablePlanHeading(loaded.reason)}. ${loaded.message}`);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setSearchPlan(null);
        setPlanUnreadable('Your search plan could not be loaded.');
      });
    return () => {
      cancelled = true;
    };
  }, [profileRevision]);
  const planTitles = useMemo(() => searchPlan?.variants.map((variant) => variant.title) ?? [], [searchPlan]);
  const planActive = planTitles.length > 0 && usePlanChoice;
  const changeUsePlan = useCallback((value: boolean) => {
    setUsePlanChoice(value);
    writeUsePlanChoice(value);
  }, []);

  // Rows pushed by `vacancy:scan-progress` (issue #252) for the scan currently running, if any --
  // used only while no final report is loaded yet (see `results` below). Reset whenever this page
  // itself starts a fresh scan; otherwise left to accumulate for as long as the page stays mounted.
  // A page that (re)mounts mid-scan starts empty here and just waits for the next progress event or
  // the scan's own completion, rather than replaying rows a previous mount already saw -- see
  // `onScanProgress`'s own doc comment on `VacancyRadarBridge` for that trade-off.
  const [partialVacancies, setPartialVacancies] = useSearchSessionField(session, setSession, 'partialVacancies');

  const [selectedKey, setSelectedKey] = useSearchSessionField(session, setSession, 'selectedKey');
  const [assistantForKey, setAssistantForKey] = useSearchSessionField(session, setSession, 'assistantForKey');
  const [page, setPage] = useSearchSessionField(session, setSession, 'page');
  // Collapsed by default: which sources came back partial/incomplete is useful detail, not
  // something worth greeting every search with a wall of amber text for.
  const [sourceWarningsOpen, setSourceWarningsOpen] = useSearchSessionField(session, setSession, 'sourceWarningsOpen');
  const [listScrollTop, setListScrollTop] = useSearchSessionField(session, setSession, 'listScrollTop');
  const [detailScrollTop, setDetailScrollTop] = useSearchSessionField(session, setSession, 'detailScrollTop');
  // #657: the Review & apply workspace replaces the detail pane in place. Search stays on screen.
  const [applyAttemptId, setApplyAttemptId] = useSearchSessionField(session, setSession, 'applyAttemptId');
  /** Set when the workspace closes, so focus goes back to the control that opened it. */
  const focusApplyOpenerRef = useRef(false);
  /** A skip in the allowlisted review dialog opened from this workspace, offered for undo (#468). */
  const [skipUndo, setSkipUndo] = useState<ApplicationAttemptRecord | null>(null);

  const [savedKeys, setSavedKeys] = useState<ReadonlySet<string>>(new Set());
  const [saveStates, setSaveStates] = useState<Record<string, SaveState>>({});
  const [saveErrors, setSaveErrors] = useState<Record<string, string>>({});
  const [prepareStates, setPrepareStates] = useState<Record<string, PrepareState>>({});
  // #720: plain liveness per result key, as main knows it. Read for the visible page without any
  // request; the one result shown in the detail pane is checked once (bounded, same verifier).
  const [liveness, setLiveness] = useState<ReadonlyMap<string, PostingLivenessView>>(() => new Map());
  const [livenessChecking, setLivenessChecking] = useState<string | null>(null);
  const mergeLiveness = useCallback((views: readonly PostingLivenessView[]) => {
    if (views.length === 0) return;
    setLiveness((current) => {
      const next = new Map(current);
      for (const view of views) next.set(view.vacancyKey, view);
      return next;
    });
  }, []);
  const [prepareErrors, setPrepareErrors] = useState<Record<string, string>>({});
  const [defaultCvName, setDefaultCvName] = useState<string | null>(null);
  // Which CLI the gap-analysis offer below actually runs through (issue #400): the effective
  // provider, matching what CvAssistant itself resolves, so this copy never names a CLI the
  // analysis won't actually use.

  const [engineCheckTick, setEngineCheckTick] = useState(0);
  const [checkingEngine, setCheckingEngine] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setCheckingEngine(true);
    void (async () => {
      try {
        const status = await window.vacancyRadar.getStatus();
        // Published even when this page has since unmounted: the sidebar wants the newest reading.
        publishEngineHealth(status);
        if (cancelled) return;
        if (status.ready) {
          setEngineState('ready');
          setEngineFailure(undefined);
        } else {
          setEngineState('unavailable');
          setEngineError(status.error ?? 'The local job cache is not ready.');
          setEngineFailure({
            ...(status.category ? { category: status.category } : {}),
            ...(status.canRebuild !== undefined ? { canRebuild: status.canRebuild } : {}),
            ...(status.details ? { details: status.details } : {}),
          });
        }
      } catch {
        if (cancelled) return;
        setEngineState('unavailable');
      } finally {
        if (!cancelled) setCheckingEngine(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [engineCheckTick]);

  const retryEngineCheck = useCallback(() => setEngineCheckTick((tick) => tick + 1), []);

  const rebuildJobCache = useCallback(async () => {
    setRebuildingCache(true);
    setCacheNotice(undefined);
    try {
      const result = await window.vacancyRadar.rebuildCache();
      if (!result.ok) {
        setCacheNotice(result.detail);
        return;
      }
      setCacheNotice(
        result.sponsorRefresh === 'ok'
          ? `The job cache was rebuilt. The damaged copy was kept as ${result.retainedFileName}.`
          : `The job cache was rebuilt and the damaged copy was kept as ${result.retainedFileName}. The sponsor register could not be refreshed yet, so sponsor checks stay limited until it is.`,
      );
      setEngineCheckTick((tick) => tick + 1);
    } catch (error) {
      setCacheNotice(describeError(error, 'could not rebuild the job cache'));
    } finally {
      setRebuildingCache(false);
    }
  }, []);

  const copyEngineDiagnostics = useCallback(async () => {
    const lines = [
      'Open Vacancy Radar job cache diagnostics',
      `Time: ${new Date().toISOString()}`,
      `Category: ${engineFailure?.category ?? 'unknown'}`,
      `Message: ${engineError ?? ''}`,
      `Details: ${engineFailure?.details ?? ''}`,
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setDiagnosticsCopied(true);
    } catch {
      setDiagnosticsCopied(false);
    }
  }, [engineError, engineFailure]);

  // Bumped by `retryLoad` to force the hydration effect below to re-run even though nothing else
  // changed: clearing `hasHydrated.current` alone doesn't, since ref mutations don't trigger
  // re-renders or re-run effects.
  const [reloadTick, setReloadTick] = useState(0);

  // Hydrate the last report. This is a `getReport`-style read of stored output; it never runs a
  // scan, so opening the page costs nothing and shows what is already known.
  useEffect(() => {
    if (hasHydrated.current) {
      setHydrating(false);
      return;
    }

    let cancelled = false;
    const requestGeneration = ++reportRequestGenerationRef.current;
    setHydrating(true);
    setLoadError(undefined);

    void (async () => {
      try {
        const report = await window.vacancyRadar.getReport();
        if (cancelled || requestGeneration !== reportRequestGenerationRef.current) return;
        setWorldwideReport(report);
        if (report) {
          // Show the saved search's own role and country in the form, but only fields the report
          // records, and only while the user has not typed anything and no scan is running.
          const context = reportSearchContext(report);
          // A newer scan or an older request is already ruled out by the generation check above.
          const restoreQuery = Boolean(context.role) && !hasEditedQueryRef.current;
          const restoreCountry = Boolean(context.country) && !hasEditedLocationRef.current;
          const restore = (current: SearchFilters): SearchFilters => ({
            ...current,
            ...(restoreQuery ? { query: context.role ?? '' } : {}),
            ...(restoreCountry ? { country: context.country ?? current.country } : {}),
          });
          if (restoreQuery || restoreCountry) {
            setFilters(restore);
            setAppliedFilters(restore);
            // The report's country beats the saved default, which must not land on top of it later.
            if (restoreCountry) hasEditedLocationRef.current = true;
          }
        }
        // A report kept from before a zero-match scan gets the same notice as in-session (#577).
        if (report && report.discoveryAudit.length > 0) {
          try {
            const kept = (await window.vacancyRadar.getReportSummary())?.keptAfterZeroMatch;
            if (cancelled || requestGeneration !== reportRequestGenerationRef.current) return;
            if (kept) setZeroMatchNotice({ checked: kept.checked, keptPrevious: true });
          } catch {
            // The notice is optional; the report itself loaded.
          }
        }
        hasHydrated.current = true;
        setReportHydrated(true);
      } catch (error) {
        if (cancelled || requestGeneration !== reportRequestGenerationRef.current) return;
        setLoadError(describeError(error, 'could not load the report'));
      } finally {
        if (!cancelled && requestGeneration === reportRequestGenerationRef.current) setHydrating(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [reloadTick, setAppliedFilters, setFilters, setReportHydrated, setWorldwideReport]);

  const retryLoad = useCallback(() => {
    hasHydrated.current = false;
    setReloadTick((tick) => tick + 1);
  }, []);

  // Backs `waitForScanToFinish` below: true once this component has unmounted, checked before
  // every state update the poll loop makes so a page the user has since navigated away from never
  // writes into stale state. A ref, not a `useEffect` cleanup flag local to one effect, because
  // this same loop is started from two different places (mount, and a losing "already running"
  // collision in `runScan` below) and must not each own an independent, only-sometimes-cleaned-up
  // timer.
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  /**
   * Subscribes to `vacancy:scan-progress` for the lifetime of this mount (issue #252), accumulating
   * each source's freshly discovered rows into `partialVacancies` -- deduplicated on `key`, since a
   * source can in principle appear more than once across a run's own retries and the same vacancy
   * must not render twice. Always subscribed, not just while `scanning` is true: this is what lets a
   * page that (re)mounts onto a scan already in flight pick up the *rest* of that scan's progress
   * events as they arrive, rather than only its final completion via `waitForScanToFinish`'s poll
   * (rows from before this mount are not replayed -- see `partialVacancies`'s own doc comment).
   * Unsubscribing on unmount is what keeps a navigate-away-and-back cycle at exactly one live
   * listener rather than accumulating one per mount.
   */
  useEffect(() => {
    return window.vacancyRadar.onScanProgress((event) => {
      // After a stop, anything still in flight belongs to a run the page has already left.
      if (stopRequestedRef.current) return;
      setPartialVacancies((current) => {
        const seen = new Set(current.map((vacancy) => vacancy.key));
        const additions = event.vacancies.filter((vacancy) => !seen.has(vacancy.key));
        return additions.length > 0 ? [...current, ...additions] : current;
      });
    });
  }, []);

  /**
   * Polls until a scan this page did not itself start (or lost the race to start) finishes, then
   * refreshes the report. Used both when this page mounts onto an already-running scan -- most
   * often its own, from before the user navigated to another page and back -- and when `runScan`
   * below loses a race against one. The scan itself runs entirely in the main process and outlives
   * this component's `scanning` state (which resets to `false` on every mount), so this is the
   * only way the page can ever stop looking idle/failed while a scan it knows nothing else about
   * is genuinely still running.
   */
  const noteStoppedScan = useCallback(() => {
    stopRequestedRef.current = false;
    setStopping(false);
    setStopNotice('Scan stopped. Your previous report is unchanged.');
  }, []);

  const waitForScanToFinish = useCallback((requestedGeneration?: number) => {
    const requestGeneration = requestedGeneration ?? ++reportRequestGenerationRef.current;
    const poll = (): void => {
      void (async () => {
        try {
          const { scanning: stillScanning } = await window.vacancyRadar.getScanStatus();
          if (unmountedRef.current || requestGeneration !== reportRequestGenerationRef.current) return;
          if (stillScanning) {
            setTimeout(poll, 3000);
            return;
          }
          // Finished, successfully or not; either way `getReport()` reflects the true current
          // state, so pick that up rather than staying on whatever was loaded (or not) before.
          const report = await window.vacancyRadar.getReport();
          if (unmountedRef.current || requestGeneration !== reportRequestGenerationRef.current) return;
          setSession((current) => {
            const reportChanged =
              (report?.runId ?? null) !== (current.report?.runId ?? null) ||
              (report?.generatedAt ?? null) !== (current.report?.generatedAt ?? null);
            if (!reportChanged) {
              return current.pendingScanFilters === null && current.reportHydrated
                ? current
                : { ...current, pendingScanFilters: null, reportHydrated: true };
            }
            return {
              ...current,
              report,
              reportHydrated: true,
              appliedFilters: current.pendingScanFilters ?? current.appliedFilters,
              pendingScanFilters: null,
              selectedKey: null,
              page: 0,
              listScrollTop: 0,
              detailScrollTop: 0,
            };
          });
          hasHydrated.current = true;
          // The real, final report is now the source of truth (see `results` below); provisional
          // rows from this run have served their purpose and stop being retained.
          setPartialVacancies([]);
          setScanning(false);
          if (stopRequestedRef.current) noteStoppedScan();
        } catch {
          // A failed status check just stops reattaching; it does not invent a scan failure for a
          // scan this page never itself started and has no error message for.
          if (!unmountedRef.current && requestGeneration === reportRequestGenerationRef.current) setScanning(false);
        }
      })();
    };
    poll();
  }, [noteStoppedScan, setPartialVacancies, setSession]);

  // Reattaches to a scan already running when this page mounts (see `waitForScanToFinish` above).
  useEffect(() => {
    void (async () => {
      try {
        const { scanning: alreadyScanning } = await window.vacancyRadar.getScanStatus();
        if (unmountedRef.current) return;
        if (alreadyScanning || hadPendingScanOnMountRef.current) {
          setScanning(true);
          waitForScanToFinish();
        }
      } catch {
        // No status available (e.g. engine not initialized yet): nothing to reattach to.
      }
    })();
  }, [waitForScanToFinish]);

  /**
   * #195: a background scan can finish entirely while this window is hidden (minimized to tray),
   * which the mount-time reattachment effect above does not cover -- that effect runs once, only
   * on mount, and only reattaches when a scan is *still* running; it does nothing for one that
   * already finished while hidden, so showing the window again would otherwise keep displaying a
   * stale report. On `visibilitychange` to `'visible'`, check cheap scan/report metadata first:
   * if the latest report is unchanged, keep the current 20k-row collection in place and avoid the
   * heavy `getReport()` transfer/recompute path.
   */
  useEffect(() => {
    function onVisibilityChange(): void {
      if (document.visibilityState !== 'visible') return;
      void (async () => {
        try {
          const { scanning: stillScanning } = await window.vacancyRadar.getScanStatus();
          if (unmountedRef.current) return;
          if (stillScanning) {
            setScanning(true);
            waitForScanToFinish();
            return;
          }
          const summary = await window.vacancyRadar.getReportSummary();
          if (unmountedRef.current) return;
          const currentRunId = worldwideReport?.runId ?? null;
          const currentGeneratedAt = worldwideReport?.generatedAt ?? null;
          if ((summary?.runId ?? null) === currentRunId && (summary?.generatedAt ?? null) === currentGeneratedAt) {
            return;
          }
          hasHydrated.current = false;
          setReloadTick((tick) => tick + 1);
        } catch {
          // No status/summary available: keep the current report instead of forcing a large reload.
        }
      })();
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [waitForScanToFinish, worldwideReport?.generatedAt, worldwideReport?.runId]);

  // Which vacancies are already in the workspace, so a row can say "Saved" rather than offering a
  // duplicate. A failure here is not worth an error banner: it costs a label, not a capability.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const jobs = await window.workspace.listSavedJobs();
        if (cancelled) return;
        setSavedKeys(new Set(jobs.map((job) => job.vacancyKey).filter((key): key is string => !!key)));
      } catch {
        // list stays empty
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // The CV card names the default CV so the gap-analysis offer is concrete about what it compares
  // against. Null (no library, or no default) is a supported state, not an error.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const documents = await window.workspace.listCvDocuments();
        if (cancelled) return;
        setDefaultCvName(documents.find((document) => document.isDefault)?.name ?? null);
      } catch {
        // the card falls back to "a CV you load"
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void window.vacancyRadar
      .getSearchProfile()
      .then((loaded) => {
        if (!cancelled) {
          setSearchProfile(loaded);
          setSearchProfileError(undefined);
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setSearchProfile(null);
          setSearchProfileError(describeError(error, 'could not load what you are looking for'));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [profileRevision]);

  const worldwideReportRef = useRef(worldwideReport);
  worldwideReportRef.current = worldwideReport;
  const hasReport = worldwideReport !== null;
  const liveResults = useMemo<SearchResult[]>(() => {
    const rows = toPartialResults(partialVacancies);
    const duplicates = duplicateResultKeys(rows);
    if (duplicates.length === 0) return rows;
    console.warn(`Search results carried repeated vacancy keys; keeping the first row for each: ${duplicates.join(', ')}`);
    return dedupeResultsByKey(rows);
  }, [partialVacancies]);
  const liveFilters = useMemo(
    () => pendingScanFilters ?? withReportQueryAlternatives(appliedFilters, session.report),
    [appliedFilters, pendingScanFilters, session.report],
  );
  const liveVisible = useMemo(
    () =>
      sortSearchResultIndex(
        filterSearchResultIndex(buildSearchResultIndex(liveResults), liveFilters),
        liveFilters.query,
        liveFilters.queryAlternatives,
      ),
    [liveFilters, liveResults],
  );
  // Count matches for the submitted search, never every raw listing emitted by a source. The latter
  // made a zero-match search announce thousands of "live vacancies" while the list correctly showed 0.
  const liveProgressCount = liveVisible.length;
  // The current scan owns the default view from the moment it starts, including its honest zero-row
  // state. Waiting for the first row before switching left the old report/query on screen and made
  // progressive search look frozen. `viewingSaved` remains the explicit opt-out during a rescan.
  const showLiveResults = scanning && (!hasReport || !viewingSaved);

  // Whether the currently displayed list is the scan's own live/provisional rows rather than the
  // saved report (issue #364). A rescan starts at 0 current matches and appends each matching row as
  // soon as it arrives; the previous report is available only through the explicit toggle.
  //
  // Never without a running scan (issue #464): a late progress event can land in `partialVacancies`
  // after the scan finished, and those rows would otherwise sit on screen as a "Live" list that
  // nothing is updating.
  // While the live view is not being shown, fall back to the saved report if one exists, or nothing.
  // This never merges partial rows into a loaded report: the final displayed list, once a real
  // `GlobalRemoteReport` is in view, is exactly what a non-streaming scan would have shown,
  // byte-for-byte.
  const results = useMemo<SearchResult[]>(() => {
    const rows = showLiveResults
      ? liveResults
      : worldwideReport
        ? toWorldwideResults(worldwideReport)
        : [];
    // `key` is the row's React key, its selection identity and its saved-job key. Two rows with one
    // key would render twice and select together, so keep the first and say so (issue #464).
    const duplicates = duplicateResultKeys(rows);
    if (duplicates.length === 0) return rows;
    console.warn(`Search results carried repeated vacancy keys; keeping the first row for each: ${duplicates.join(', ')}`);
    return dedupeResultsByKey(rows);
  }, [liveResults, showLiveResults, worldwideReport]);

  // Spoken scan signals (issue #456): start, throttled progress, then finish or failure. The text
  // goes through the always-mounted app-level announcer; the visible banner stays for sighted users.
  const announce = useAnnounce();
  const wasScanningRef = useRef(false);
  const lastAnnouncedCountRef = useRef(0);
  const latestRef = useRef({ resultCount: 0, failed: false });
  latestRef.current = { resultCount: results.length, failed: scanError !== undefined };
  useEffect(() => {
    if (scanning === wasScanningRef.current) return;
    wasScanningRef.current = scanning;
    if (scanning) {
      lastAnnouncedCountRef.current = 0;
      announce(SCAN_STARTED_ANNOUNCEMENT);
    } else {
      announce(latestRef.current.failed ? SCAN_FAILED_ANNOUNCEMENT : scanFinishedAnnouncement(latestRef.current.resultCount));
    }
  }, [scanning, announce]);
  useEffect(() => {
    if (!scanning) return;
    const text = progressAnnouncement(liveProgressCount, lastAnnouncedCountRef.current);
    if (text === undefined) return;
    lastAnnouncedCountRef.current = liveProgressCount;
    announce(text);
  }, [scanning, liveProgressCount, announce]);

  // The saved report's own rows, independent of whichever view is currently on screen -- drives
  // report-level messaging (e.g. "this report has no scores yet") that must stay about the saved
  // report even while the live view is what's actually rendered.
  const savedResults = useMemo<SearchResult[]>(
    () => (worldwideReport ? toWorldwideResults(worldwideReport) : []),
    [worldwideReport],
  );

  const resultIndex = useMemo(() => buildSearchResultIndex(results), [results]);
  // The filters that actually describe what's currently on screen: while live/provisional rows are
  // shown, that's the just-submitted scan criteria, not the last-applied report's filters --
  // otherwise a fresh scan's live rows render against stale (or, on a first-ever scan, empty)
  // filters until the scan resolves, showing every raw discovery hit as if it already matched the
  // just-submitted role/location. Every read site that describes the current view (the list itself,
  // and the salary note/count below) must derive from this single value, not `appliedFilters`
  // directly, so they never disagree about which filters are in effect.
  const effectiveFilters = useMemo(
    () => (showLiveResults ? liveFilters : withReportQueryAlternatives(appliedFilters, session.report)),
    [appliedFilters, liveFilters, session.report, showLiveResults],
  );
  const visible = useMemo(
    () =>
      showLiveResults
        ? liveVisible
        : sortSearchResultIndex(
            filterSearchResultIndex(resultIndex, effectiveFilters),
            effectiveFilters.query,
            effectiveFilters.queryAlternatives,
          ),
    [effectiveFilters, liveVisible, resultIndex, showLiveResults],
  );

  const pageCount = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const pageItems = useMemo(
    () => visible.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE),
    [visible, page],
  );

  const unscoredCount = useMemo(() => visible.filter((result) => result.profileScore == null).length, [visible]);

  const sources = useMemo(() => sourceOptions(results), [results]);
  const employmentTypes = useMemo(() => employmentOptions(results), [results]);

  // The live view and the previous report each keep their own page, selection and scroll. Entering
  // the live view puts the report's view aside; leaving it (the toggle, or a scan that failed or was
  // stopped, so the same report is still loaded) brings it back untouched. A scan that loaded a new
  // report keeps the live view's state, which the revalidation below then fits to that report.
  // Declared before the revalidation so its update is queued first in the same commit.
  const savedViewRef = useRef<{ report: GlobalRemoteReport | null; view: ListViewState } | null>(null);
  const liveViewRef = useRef<ListViewState | null>(null);
  const wasLiveRef = useRef(showLiveResults);
  useEffect(() => {
    if (wasLiveRef.current === showLiveResults) return;
    wasLiveRef.current = showLiveResults;
    const report = worldwideReportRef.current;
    if (showLiveResults) {
      setSession((current) => {
        savedViewRef.current = { report, view: pickListView(current) };
        return { ...current, ...(liveViewRef.current ?? EMPTY_LIST_VIEW) };
      });
      return;
    }
    const saved = savedViewRef.current;
    savedViewRef.current = null;
    setSession((current) => {
      liveViewRef.current = scanning ? pickListView(current) : null;
      return saved && saved.report === report ? { ...current, ...saved.view } : current;
    });
  }, [scanning, setSession, showLiveResults]);
  useEffect(() => {
    if (!scanning) liveViewRef.current = null;
  }, [scanning]);

  // Revalidate restored view state together. If a newer report removed the selected vacancy or
  // shortened the result set, the detail pane follows the first row on the surviving page.
  useEffect(() => {
    setSession((current) => {
      let nextPage = Math.min(current.page, pageCount - 1);
      let nextSelectedKey = current.selectedKey;
      const preferredIndex = preferredSelectedKey
        ? visible.findIndex((result) => result.key === preferredSelectedKey)
        : -1;

      if (preferredIndex >= 0) {
        nextPage = Math.floor(preferredIndex / PAGE_SIZE);
        nextSelectedKey = preferredSelectedKey;
      } else if (!nextSelectedKey || !visible.some((result) => result.key === nextSelectedKey)) {
        nextSelectedKey = visible[nextPage * PAGE_SIZE]?.key ?? visible[0]?.key ?? null;
      }

      const pageChanged = nextPage !== current.page;
      const selectionChanged = nextSelectedKey !== current.selectedKey;
      if (!pageChanged && !selectionChanged) return current;
      return {
        ...current,
        page: nextPage,
        selectedKey: nextSelectedKey,
        listScrollTop: pageChanged ? 0 : current.listScrollTop,
        detailScrollTop: selectionChanged ? 0 : current.detailScrollTop,
        assistantForKey: selectionChanged ? null : current.assistantForKey,
      };
    });
  }, [pageCount, preferredSelectedKey, setSession, visible]);

  // The detail pane only ever shows a vacancy the list on screen shows: a selection that is on
  // another page, or that a refresh just removed, falls back to the empty state (#562).
  const selected = useMemo(
    () => pageItems.find((result) => result.key === selectedKey) ?? null,
    [pageItems, selectedKey],
  );

  const livenessPageKeys = useMemo(
    () => pageItems.filter((result) => !result.provisional).map((result) => result.key).join('\n'),
    [pageItems],
  );
  useEffect(() => {
    const read = window.applicationPipeline?.postingLiveness;
    if (typeof read !== 'function' || livenessPageKeys.length === 0) return;
    let cancelled = false;
    read(livenessPageKeys.split('\n'))
      .then((views) => {
        if (!cancelled) mergeLiveness(views);
      })
      .catch(() => {
        // Nothing known is "Not checked yet", which is what the rows already say.
      });
    return () => {
      cancelled = true;
    };
  }, [livenessPageKeys, mergeLiveness]);

  const selectedLivenessKey = selected && !selected.provisional ? selected.key : null;
  useEffect(() => {
    const check = window.applicationPipeline?.checkPostingLiveness;
    if (typeof check !== 'function' || selectedLivenessKey === null) return;
    let cancelled = false;
    setLivenessChecking(selectedLivenessKey);
    check(selectedLivenessKey)
      .then((view) => {
        if (!cancelled) mergeLiveness([view]);
      })
      .catch(() => {
        // A check that could not run changes nothing shown; preparation checks again before AI work.
      })
      .finally(() => {
        if (!cancelled) setLivenessChecking((current) => (current === selectedLivenessKey ? null : current));
      });
    return () => {
      cancelled = true;
    };
  }, [selectedLivenessKey, mergeLiveness]);

  const reportHasOnlyUnscoredRows =
    worldwideReport !== null && savedResults.length > 0 && savedResults.every((r) => r.profileScore === null);
  const currentProfileConfigured =
    searchProfile !== null && (searchProfile.targetRoles.length > 0 || searchProfile.strongestSkills.length > 0);
  const currentProfileScanQuery =
    searchProfile?.targetRoles.find((role) => role.trim())?.trim() ??
    searchProfile?.strongestSkills.find((skill) => skill.trim())?.trim() ??
    '';
  const emptyStateRoles = [
    ...new Set((searchProfile?.targetRoles ?? []).map((role) => role.trim()).filter(Boolean)),
  ].slice(0, 3);
  // Runs after every render until the button exists (the profile loads asynchronously).
  useEffect(() => {
    if (!handoffFocusPendingRef.current || !firstRoleButtonRef.current) return;
    handoffFocusPendingRef.current = false;
    firstRoleButtonRef.current.focus();
  });
  const profileNotConfigured = reportHasOnlyUnscoredRows && searchProfile !== null && !currentProfileConfigured;
  const reportNeedsRescore = reportHasOnlyUnscoredRows && currentProfileConfigured;
  const profileScoringUnknown = reportHasOnlyUnscoredRows && searchProfileError;
  const sourceCoverage = useMemo(
    () => (worldwideReport ? summarizeSourceCoverage(worldwideReport.discoverySources) : null),
    [worldwideReport],
  );
  const sourceWarnings = sourceCoverage?.warnings ?? [];
  const aiWebSearchNotice = useMemo(
    () => (worldwideReport ? describeAiWebSearchFailure(worldwideReport.discoverySources, worldwideReport.generatedAt) : null),
    [worldwideReport],
  );
  // A usage limit hit by AI web search is Claude's, whatever the default tool is: shown on the AI
  // runtime page too, the same way any other Claude limit is. The report may be a saved one from
  // days ago, so a limit is recorded only while it can still be in force (its reset is ahead, or,
  // with no reset time, the report is under five hours old) and never over a newer Claude limit.
  const aiLimitResetLabel = aiWebSearchNotice?.limit?.resetLabel;
  const aiLimitResetAt = aiWebSearchNotice?.limit?.resetAt;
  const aiLimitHit = aiWebSearchNotice?.limit !== undefined;
  const reportGeneratedAt = worldwideReport?.generatedAt;
  useEffect(() => {
    if (!aiLimitHit) return;
    const now = Date.now();
    const parsed = reportGeneratedAt ? Date.parse(reportGeneratedAt) : NaN;
    const reachedAt = Number.isNaN(parsed) ? now : parsed;
    if (aiLimitResetAt !== undefined ? aiLimitResetAt <= now : now - reachedAt > UNTIMED_LIMIT_MAX_AGE_MS) return;
    const existing = activeProviderLimit('claude', now);
    if (existing && existing.reachedAt >= reachedAt) return;
    recordProviderLimit({
      provider: 'claude',
      reachedAt,
      ...(aiLimitResetLabel ? { resetLabel: aiLimitResetLabel } : {}),
      ...(aiLimitResetAt !== undefined ? { resetAt: aiLimitResetAt } : {}),
    });
  }, [aiLimitHit, aiLimitResetLabel, aiLimitResetAt, reportGeneratedAt]);

  const [copiedScanLogRunId, setCopiedScanLogRunId] = useState<string>();
  // The full run log is not shown on the Search page; it is copied on demand (#562).
  const copyScanLog = useCallback(async () => {
    if (!worldwideReport) return;
    const stats = worldwideReport.statistics;
    const lines = [
      `Run ${worldwideReport.runId}, generated ${new Date(worldwideReport.generatedAt).toLocaleString()}`,
      `${(stats.rawRowsFetched ?? stats.discoveryListings).toLocaleString()} listings fetched, ${stats.discoveryUniqueListings.toLocaleString()} unique vacancies`,
      // What the AI step was told about this run (#684): submitted search terms and counts only. The
      // terms are free text the person typed, so they go through the same redaction as the warnings below, and a
      // saved report from another build is described defensively rather than trusted.
      ...worldwideReport.discoverySources.flatMap((source) =>
        source.aiSearchIntent ? [describeAiIntentProvenance(source.aiSearchIntent, redactDiagnosticsText)] : [],
      ),
      // The reviewed search plan, if the run used one (#686): its allowance, what was used, and how each
      // approved title and each source handled it. Typed titles go through the same redaction.
      ...describeSearchPlanDiagnostics(worldwideReport, redactDiagnosticsText),
      // Both the summary and the underlying reason: the summary alone ("the session failed to
      // start") hid why AI web search failed (#559).
      ...sourceWarnings.map((source) => {
        const summary = source.completenessReason ?? source.error ?? source.status;
        const reason = source.error && source.error !== summary ? ` ${source.error}` : '';
        return redactDiagnosticsText(`${discoveryProviderLabel(source.provider)} (${source.id}, ${source.status}): ${summary}${reason}`);
      }),
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopiedScanLogRunId(worldwideReport.runId);
    } catch {
      setCopiedScanLogRunId(undefined);
    }
  }, [worldwideReport, sourceWarnings]);
  const planCoverageNotice = searchPlanCoverageNotice(worldwideReport);
  const planStatusNotice = searchPlanStatusNotice(worldwideReport);
  const scanBounds = worldwideReport?.scanBounds;
  const scanIncomplete = scanBounds?.complete === false;
  // Whether the rows currently on screen are provisional/live rather than the saved report -- drives
  // both the "not final" messaging and gating of report-only actions like Prepare application.
  // Deliberately never checks `profileNotConfigured` (which requires a real report): a streaming
  // row's null `profileScore` is expected and temporary, never "profile not configured".
  const isStreamingPartial = showLiveResults;
  const busy = hydrating || scanning;

  // A finished scan with no matches must not wipe the last report that had some (#561): the old
  // report stays on screen and a notice says what the scan checked. With nothing to keep, the new
  // empty report is shown so its empty state can report the same numbers.
  const acceptScanReport = useCallback(
    (report: GlobalRemoteReport) => {
      const noMatches = report.discoveryAudit.length === 0;
      const checked = report.statistics.rawRowsFetched ?? report.statistics.discoveryListings;
      setSession((current) => {
        const keepPrevious = noMatches && (current.report?.discoveryAudit.length ?? 0) > 0;
        return {
          ...current,
          report: keepPrevious ? current.report : report,
          reportHydrated: true,
          appliedFilters: keepPrevious ? current.appliedFilters : (current.pendingScanFilters ?? current.appliedFilters),
          pendingScanFilters: null,
          selectedKey: keepPrevious ? current.selectedKey : null,
          page: keepPrevious ? current.page : 0,
          listScrollTop: keepPrevious ? current.listScrollTop : 0,
          detailScrollTop: keepPrevious ? current.detailScrollTop : 0,
        };
      });
      setZeroMatchNotice(
        noMatches ? { checked, keptPrevious: (worldwideReportRef.current?.discoveryAudit.length ?? 0) > 0 } : undefined,
      );
    },
    [setSession],
  );

  const runScan = useCallback(async (queryOverride?: string) => {
    if (engineState === 'unavailable') return;
    const scanFilters = queryOverride === undefined ? filters : { ...filters, query: queryOverride };
    const query = scanFilters.query.trim();
    if (!query) {
      setScanning(false);
      setScanError(undefined);
      setScanGuard('Add a role or keyword before starting a new worldwide scan.');
      return;
    }
    const salaryMinimum = scanFilters.salaryMinimum ?? '';
    try {
      parseMinimumAnnualSalary(salaryMinimum);
    } catch (error) {
      setScanError(describeError(error, 'invalid minimum annual salary'));
      return;
    }
    const requestGeneration = ++reportRequestGenerationRef.current;
    stopRequestedRef.current = false;
    setStopping(false);
    setStopNotice(undefined);
    setZeroMatchNotice(undefined);
    setScanning(true);
    setScanError(undefined);
    setScanGuard(undefined);
    setLoadError(undefined);
    // The live view applies the same OR set the scan will, so a row found under another approved title
    // is not hidden by the typed query while it streams in (#686).
    setPendingScanFilters(
      planActive
        ? {
            ...scanFilters,
            queryAlternatives: planTitles.filter((title) => title.trim().toLowerCase() !== query.toLowerCase()),
          }
        : scanFilters,
    );
    // A fresh scan this page itself starts has no partial rows yet -- clear whatever an earlier
    // run (or an earlier mount's now-gone accumulation) left behind, so a rescan's own progress
    // events build a clean list rather than mixing in a previous run's provisional rows.
    setPartialVacancies([]);
    // Every new scan defaults back to its own live view (issue #364), not whatever the user had
    // chosen for a previous rescan.
    setViewingSaved(false);
    try {
      const report = await window.vacancyRadar.runScan({
        mode: 'query',
        query,
        ...(scanFilters.country !== 'all' ? { country: scanFilters.country } : {}),
        ...(scanFilters.employment !== 'any' ? { employment: scanFilters.employment } : {}),
        ...(salaryMinimum.trim()
          ? {
              salary: {
                minimumAnnual: salaryMinimum,
                currency: scanFilters.salaryCurrency ?? 'EUR',
                includeUnknown: scanFilters.includeUnknownSalary ?? true,
              },
            }
          : {}),
        // Omitted entirely when off, exactly like `country`/`employment`/`salary` above, so a scan
        // that never opts in produces byte-identical requests to before this feature existed.
        ...(aiWebDiscovery ? { aiWebDiscovery: true } : {}),
        // Only a switched-on plan with approved titles; omitted otherwise so a literal search is unchanged.
        ...(planActive ? { useSearchPlan: true } : {}),
      });
      if (unmountedRef.current || requestGeneration !== reportRequestGenerationRef.current) return;
      acceptScanReport(report);
      hasHydrated.current = true;
      setScanning(false);
      setPartialVacancies([]);
    } catch (error) {
      const message = describeError(error, 'scan failed');
      if (unmountedRef.current || requestGeneration !== reportRequestGenerationRef.current) return;
      // The reattachment effect above disables Search while a scan (including one from before
      // this page mounted) is already running, so this should be unreachable in normal use. It
      // survives as a safety net for a narrow race (e.g. a scan started by another process just
      // after the status check resolved): stays in the "scanning" state and waits for the real
      // scan to finish, rather than reporting this attempt's own rejection as "scan failed", which
      // would read as this attempt having broken something.
      if (message.includes('already running')) {
        // This attempt's own (losing) criteria are not the real scan's -- clearing them here, not
        // just on outright failure below, keeps the live view from filtering the *other* scan's
        // rows by this attempt's unrelated, stale query while `waitForScanToFinish` catches up.
        setPendingScanFilters(null);
        waitForScanToFinish(requestGeneration);
      } else if (stopRequestedRef.current || message.includes('The scan was stopped')) {
        // The person stopped it: the saved report is still the report, and this is not a failure.
        setPendingScanFilters(null);
        setPartialVacancies([]);
        setScanning(false);
        noteStoppedScan();
      } else {
        setPendingScanFilters(null);
        // This attempt's own criteria are gone (line above), but rows it already streamed into
        // `partialVacancies` before failing are not -- left in place, they would render against
        // whatever `appliedFilters` happens to be, resurrecting the unfiltered-live-view bug #394
        // fixed for the success path.
        setPartialVacancies([]);
        setScanning(false);
        setScanError(message);
      }
    }
  }, [acceptScanReport, aiWebDiscovery, engineState, filters, noteStoppedScan, planActive, planTitles, setPendingScanFilters, setSession, waitForScanToFinish]);

  const runBrowseAllScan = useCallback(async () => {
    const requestGeneration = ++reportRequestGenerationRef.current;
    setConfirmBrowseAll(false);
    stopRequestedRef.current = false;
    setStopping(false);
    setStopNotice(undefined);
    setZeroMatchNotice(undefined);
    setScanning(true);
    setScanError(undefined);
    setScanGuard(undefined);
    setLoadError(undefined);
    setPendingScanFilters(browseAllViewFilters(filters));
    setPartialVacancies([]);
    setViewingSaved(false);
    try {
      const report = await window.vacancyRadar.runScan({
        mode: 'browse_all',
        ...(aiWebDiscovery ? { aiWebDiscovery: true } : {}),
      });
      if (unmountedRef.current || requestGeneration !== reportRequestGenerationRef.current) return;
      acceptScanReport(report);
      hasHydrated.current = true;
      setScanning(false);
      setPartialVacancies([]);
    } catch (error) {
      const message = describeError(error, 'scan failed');
      if (unmountedRef.current || requestGeneration !== reportRequestGenerationRef.current) return;
      if (message.includes('already running')) {
        // This attempt's own (losing) criteria are not the real scan's -- clearing them here, not
        // just on outright failure below, keeps the live view from filtering the *other* scan's
        // rows by this attempt's unrelated, stale query while `waitForScanToFinish` catches up.
        setPendingScanFilters(null);
        waitForScanToFinish(requestGeneration);
      } else if (stopRequestedRef.current || message.includes('The scan was stopped')) {
        // The person stopped it: the saved report is still the report, and this is not a failure.
        setPendingScanFilters(null);
        setPartialVacancies([]);
        setScanning(false);
        noteStoppedScan();
      } else {
        setPendingScanFilters(null);
        // This attempt's own criteria are gone (line above), but rows it already streamed into
        // `partialVacancies` before failing are not -- left in place, they would render against
        // whatever `appliedFilters` happens to be, resurrecting the unfiltered-live-view bug #394
        // fixed for the success path.
        setPartialVacancies([]);
        setScanning(false);
        setScanError(message);
      }
    }
  }, [acceptScanReport, aiWebDiscovery, filters, noteStoppedScan, setPendingScanFilters, setSession, waitForScanToFinish]);

  const handleRescore = useCallback(() => {
    const query = currentProfileScanQuery;
    if (!query) return;
    const nextFilters = { ...filters, query };
    setFilters(nextFilters);
    void runScan(query);
  }, [currentProfileScanQuery, filters, runScan, setFilters]);

  // Commits the current draft only when the upstream refresh succeeds and installs its report.
  const { status: scanStatus, now: scanNow } = useScanStatus(scanning);

  const handleStopScan = useCallback(async () => {
    const scanId = scanStatus?.scanId;
    if (!scanId) return;
    stopRequestedRef.current = true;
    setStopping(true);
    try {
      const { cancelled } = await window.vacancyRadar.cancelScan(scanId);
      if (!cancelled) {
        // It finished (or another run started) before the stop landed: nothing was stopped.
        stopRequestedRef.current = false;
        setStopping(false);
      }
    } catch {
      stopRequestedRef.current = false;
      setStopping(false);
    }
  }, [scanStatus?.scanId]);

  const handleSearch = useCallback(() => {
    void runScan();
  }, [runScan]);

  const handleRoleSearch = useCallback((role: string) => {
    setFilters((current) => ({ ...current, query: role }));
    void runScan(role);
  }, [runScan, setFilters]);

  // Welcome handoff: only puts the role in the field and moves focus. The person still clicks.
  const handoffFocusPendingRef = useRef(false);
  const firstRoleButtonRef = useRef<HTMLButtonElement | null>(null);
  const handoffId = handoff?.id;
  const handoffRole = handoff?.role;
  useEffect(() => {
    if (handoffId === undefined || !handoffRole) return;
    setFilters((current) => (current.query.trim() ? current : { ...current, query: handoffRole }));
    handoffFocusPendingRef.current = true;
  }, [handoffId, handoffRole, setFilters]);

  const handleBrowseAll = useCallback(() => {
    if (engineState === 'unavailable') return;
    setConfirmBrowseAll(true);
  }, [engineState]);

  const handleFiltersChange = useCallback((patch: Partial<SearchFilters>) => {
    if (typeof patch.query === 'string') hasEditedQueryRef.current = true;
    if (typeof patch.query === 'string' && patch.query.trim()) setScanGuard(undefined);
    setFilters((current) => ({ ...current, ...patch }));
    const changesScanCriteria =
      patch.query !== undefined ||
      patch.country !== undefined ||
      patch.employment !== undefined ||
      patch.salaryMinimum !== undefined ||
      patch.salaryCurrency !== undefined ||
      patch.includeUnknownSalary !== undefined;
    if (changesScanCriteria) return;
    setAppliedFilters((current) => ({ ...current, ...patch }));
    setPendingScanFilters((current) => (current ? { ...current, ...patch } : null));
    setPage(0);
    setListScrollTop(0);
  }, [setAppliedFilters, setFilters, setListScrollTop, setPage, setPendingScanFilters]);

  /** Country is a draft scan criterion. Moving off Netherlands also clears the hidden sponsor-only
   * refinement in applied state so it cannot keep narrowing results invisibly. */
  const handleLocationChange = useCallback((value: string) => {
    hasEditedLocationRef.current = true;
    const patch = value === 'Netherlands' ? { country: value } : { country: value, sponsorOnly: false };
    setFilters((current) => ({ ...current, ...patch }));
    if (value !== 'Netherlands') {
      setAppliedFilters((current) => ({ ...current, sponsorOnly: false }));
      setPendingScanFilters((current) => (current ? { ...current, sponsorOnly: false } : null));
    }
  }, [setAppliedFilters, setFilters, setPendingScanFilters]);

  // The one filter action that applies immediately, with no separate Search click: an explicit
  // reset is already a deliberate commitment, not a still-being-typed draft.
  const handleClearFilters = useCallback(() => {
    setSession((current) => ({
      ...current,
      filters: { ...DEFAULT_FILTERS },
      appliedFilters: { ...DEFAULT_FILTERS },
      pendingScanFilters: null,
      selectedKey: null,
      page: 0,
      listScrollTop: 0,
      detailScrollTop: 0,
    }));
  }, [setSession]);

  // A completed scan resets the list to the top. Only an explicit choice should
  // follow a vacancy to a different rank, not the live list's automatic selection.
  const livePickRef = useRef<{ key: string; report: GlobalRemoteReport | null } | null>(null);
  const revealPickRef = useRef<string | null>(null);
  useEffect(() => {
    if (scanning) return;
    const pick = livePickRef.current;
    livePickRef.current = null;
    if (!pick || pick.report === worldwideReport || preferredSelectedKey) return;
    const index = visible.findIndex((row) => row.key === pick.key);
    if (index < 0) return;
    revealPickRef.current = pick.key;
    setSession((current) => ({ ...current, selectedKey: pick.key, page: Math.floor(index / PAGE_SIZE) }));
  }, [scanning, worldwideReport, preferredSelectedKey, visible, setSession]);

  useEffect(() => {
    if (!selectedKey || revealPickRef.current !== selectedKey) return;
    revealPickRef.current = null;
    rootRef.current?.querySelector<HTMLElement>('[data-result-key][aria-current="true"]')
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedKey, pageItems]);

  const handleSelect = useCallback((result: SearchResult) => {
    if (showLiveResults) livePickRef.current = { key: result.key, report: worldwideReport };
    setSelectedKey(result.key);
    setDetailScrollTop(0);
    // Choosing another result leaves the workspace; the application keeps preparing in main.
    setApplyAttemptId(null);
    if (singlePane) {
      paneFocusRef.current = 'detail';
      setPaneView('detail');
    }
  }, [setApplyAttemptId, setDetailScrollTop, setSelectedKey, showLiveResults, singlePane, worldwideReport]);

  const handleBackToResults = useCallback(() => {
    paneFocusRef.current = 'row';
    setPaneView('list');
  }, []);

  const handleSave = useCallback(async () => {
    if (!selected) return;
    const key = selected.key;
    setSaveStates((current) => ({ ...current, [key]: 'saving' }));
    setSaveErrors((current) => {
      const { [key]: _removed, ...rest } = current;
      return rest;
    });
    try {
      await window.workspace.createSavedJob(savedJobInputFor(selected));
      setSaveStates((current) => ({ ...current, [key]: 'saved' }));
      setSavedKeys((current) => new Set(current).add(key));
      onSavedJobsChanged?.();
    } catch (error) {
      setSaveStates((current) => ({ ...current, [key]: 'idle' }));
      setSaveErrors((current) => ({ ...current, [key]: describeError(error, 'could not save this job') }));
    }
  }, [onSavedJobsChanged, selected]);

  const handlePrepare = useCallback(async (options: { anyway?: boolean } = {}) => {
    // Gated on the selected row's own `provisional` flag, not the page-level scanning state
    // (issue #363): a provisional row must never start application preparation, whether it's
    // provisional because no report has loaded yet or because the user is viewing a rescan's live
    // rows while an old report still exists.
    if (!selected || selected.provisional) return;
    // #720: a posting a check found closed never starts from the primary action. "Prepare anyway" is
    // the explicit secondary path; main checks again before any AI work and, if it is still closed,
    // waits for Get ready anyway, which is recorded with its time.
    if (liveness.get(selected.key)?.state === 'closed' && options.anyway !== true) return;
    const key = selected.key;
    setPrepareStates((current) => ({ ...current, [key]: 'preparing' }));
    setPrepareErrors((current) => {
      const { [key]: _removed, ...rest } = current;
      return rest;
    });
    try {
      const result = await window.applicationPipeline.startFromVacancy(key);
      if (!result.ok || !result.attemptId) {
        throw new Error(result.detail ?? 'could not prepare this application');
      }
      setSavedKeys((current) => new Set(current).add(key));
      setSaveStates((current) => ({ ...current, [key]: 'saved' }));
      onSavedJobsChanged?.();
      // #657: no tab switch and no dialog. The workspace opens here, in place of the detail pane.
      setApplyAttemptId(result.attemptId);
      if (singlePane) setPaneView('detail');
    } catch (error) {
      setPrepareErrors((current) => ({
        ...current,
        [key]: describeError(error, 'could not prepare this application'),
      }));
    } finally {
      setPrepareStates((current) => ({ ...current, [key]: 'idle' }));
    }
  }, [liveness, onSavedJobsChanged, selected, setApplyAttemptId, singlePane]);

  const saveState: SaveState = selected
    ? (saveStates[selected.key] ?? (savedKeys.has(selected.key) ? 'saved' : 'idle'))
    : 'idle';
  const saveError = selected ? saveErrors[selected.key] : undefined;
  const prepareState: PrepareState = selected ? (prepareStates[selected.key] ?? 'idle') : 'idle';
  const prepareError = selected ? prepareErrors[selected.key] : undefined;

  // The count of what is actually shown after filtering, not the raw size of the loaded report:
  // the latter isn't a number a user can do anything with here (there is no "browse everything"
  // view), so pairing it with the real, viewable count as "X of Y" read as a mismatch to explain
  // rather than useful context.
  const reportSalaryCounts = useMemo(() => salaryCounts(results, effectiveFilters), [effectiveFilters, results]);
  const salaryNote = effectiveFilters.salaryMinimum?.trim()
    ? `${reportSalaryCounts.comparable.toLocaleString()} comparable · ${reportSalaryCounts.unknown.toLocaleString()} unknown`
    : SALARY_NOTE;

  // A window narrowed while a vacancy is open keeps showing that vacancy instead of dropping back to
  // the list. A page that starts narrow still opens on the list.
  const wasTwoPaneRef = useRef(false);
  useEffect(() => {
    if (pageWidth === null) return;
    if (singlePane && wasTwoPaneRef.current && selectedKey) setPaneView('detail');
    wasTwoPaneRef.current = !singlePane;
  }, [pageWidth, singlePane, selectedKey]);

  const showWorkspace = applyAttemptId !== null && (!singlePane || paneView === 'detail');
  const showDetailPane = !!selected && (!singlePane || paneView === 'detail');
  const showListPane = !singlePane || paneView === 'list' || (!selected && applyAttemptId === null);

  // A workspace opened from elsewhere (the notification, Letters) while the page is narrow shows it.
  useEffect(() => {
    if (applyAttemptId !== null && singlePane) setPaneView('detail');
  }, [applyAttemptId, singlePane]);

  const closeApplyWorkspace = useCallback(() => {
    focusApplyOpenerRef.current = true;
    setApplyAttemptId(null);
  }, [setApplyAttemptId]);

  // An application that already finished goes to the Applications history view instead.
  const handleApplyFinished = useCallback((attempt: ApplicationAttemptRecord) => {
    setApplyAttemptId(null);
    onViewFinishedAttempt?.(attempt.id);
  }, [onViewFinishedAttempt, setApplyAttemptId]);

  // The same undo the Applications page offers: restore the exact checkpoint only if the
  // application is still skipped, then reopen it here.
  const handleUndoApplySkip = useCallback(async () => {
    const skipped = skipUndo;
    if (!skipped) return;
    setSkipUndo(null);
    try {
      await restoreSkippedAttempt(skipped);
      setApplyAttemptId(skipped.id);
    } catch {
      announce('We could not undo the skip.');
    }
  }, [announce, setApplyAttemptId, skipUndo]);

  // Back from the workspace: focus returns to Apply on the vacancy it came from, or to the vacancy
  // heading when that control is not there. With no vacancy selected (opened from the notification
  // or a trip to Letters) it goes to the first result, or to the page heading.
  useEffect(() => {
    if (applyAttemptId !== null || !focusApplyOpenerRef.current) return;
    focusApplyOpenerRef.current = false;
    const opener =
      document.querySelector<HTMLElement>('[data-apply-opener]:not([disabled])') ??
      document.querySelector<HTMLElement>('[data-vacancy-heading]') ??
      document.querySelector<HTMLElement>('[data-result-key]');
    if (opener) {
      opener.focus({ preventScroll: false });
      return;
    }
    const heading = document.querySelector<HTMLElement>('h1');
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  }, [applyAttemptId]);

  const applyWorkspacePane = applyAttemptId ? (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto" data-testid="search-apply-pane">
        <ApplyWorkspace
          key={applyAttemptId}
          attemptId={applyAttemptId}
          closeLabel={selected ? 'Back to the vacancy' : hasReport ? 'Back to results' : 'Back to Search'}
          onClose={closeApplyWorkspace}
          onOpenAttempt={setApplyAttemptId}
          onChanged={onSavedJobsChanged}
          onSkipped={setSkipUndo}
          {...(onViewFinishedAttempt ? { onFinished: handleApplyFinished } : {})}
          {...(onGenerateLetter ? { onGenerateLetter } : {})}
        />
      </div>
    </div>
  ) : null;

  // Moves focus where the person just went: the detail heading after choosing a vacancy, the row
  // they came from after Back (#451). Runs after the pane has rendered, once per change.
  useEffect(() => {
    const target = paneFocusRef.current;
    if (!target || !singlePane) return;
    paneFocusRef.current = null;
    if (target === 'detail') {
      const heading = document.querySelector<HTMLElement>('[data-vacancy-heading]');
      heading?.focus({ preventScroll: false });
      heading?.scrollIntoView?.({ block: 'start' });
    } else if (selectedKey) {
      const rows = document.querySelectorAll<HTMLElement>('[data-result-key]');
      for (const row of rows) {
        if (row.dataset.resultKey === selectedKey) {
          row.focus({ preventScroll: true });
          row.scrollIntoView?.({ block: 'nearest' });
          break;
        }
      }
    }
  }, [paneView, singlePane, selectedKey]);

  // The list header is visible in every layout, so it carries the saved search's role and date.
  const summary =
    worldwideReport && !isStreamingPartial
      ? describeReportSummary(worldwideReport, visible.length)
      : hasReport || isStreamingPartial
        ? `${visible.length} ${visible.length === 1 ? 'vacancy' : 'vacancies'}${isStreamingPartial ? ' so far' : ''}`
        : 'No results yet';

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col">
      <div className="px-6">
        <SearchFilterBar
          onLocationChange={handleLocationChange}
          filters={filters}
          onFiltersChange={handleFiltersChange}
          onSearch={handleSearch}
          onBrowseAll={handleBrowseAll}
          onClear={handleClearFilters}
          sources={sources}
          employmentTypes={employmentTypes}
          busy={busy}
          salaryNote={salaryNote}
          hasReport={hasReport}
          appliedQuery={effectiveFilters.query}
          aiWebDiscovery={aiWebDiscovery}
          onAiWebDiscoveryChange={setAiWebDiscovery}
          aiWebDiscoveryAvailable={currentProfileConfigured}
          searchPlanTitleCount={planTitles.length}
          searchPlanTitles={planTitles}
          useSearchPlan={planActive}
          onUseSearchPlanChange={changeUsePlan}
          onOpenSearchProfile={() => setProfileEditorOpen(true)}
          scanUnavailable={engineState === 'unavailable'}
        />
        {/* Only over ranked results: the empty page keeps its one role flow (the field and the role buttons). */}
        {worldwideReport !== null && currentProfileConfigured && !reportHasOnlyUnscoredRows && (
          <RankingSummary profile={searchProfile} onEdit={() => setProfileEditorOpen(true)} />
        )}
        {profileEditorOpen && (
          <ProfileEditDialog
            onClose={() => setProfileEditorOpen(false)}
            onChanged={() => setProfileRevision((revision) => revision + 1)}
          />
        )}
      </div>

      <div className="flex-none px-6">
        {engineState === 'unavailable' && (
          <ErrorBanner
            className="mt-3"
            details={engineFailure?.details}
            detailsLabel="Show technical details"
            action={
              <>
                {engineFailure?.canRebuild && (
                  <button
                    type="button"
                    className="btn btn-primary btn-xs"
                    onClick={() => void rebuildJobCache()}
                    disabled={rebuildingCache}
                  >
                    {rebuildingCache && <span className="loading loading-spinner loading-xs" aria-hidden="true" />}
                    Rebuild job cache
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-outline btn-xs"
                  onClick={retryEngineCheck}
                  disabled={checkingEngine || rebuildingCache}
                >
                  {checkingEngine && <span className="loading loading-spinner loading-xs text-base-content" aria-hidden="true" />}
                  Check again
                </button>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => void copyEngineDiagnostics()}>
                  {diagnosticsCopied ? 'Copied' : 'Copy diagnostics'}
                </button>
              </>
            }
          >
            Searching is not available right now.{' '}
            {engineFailure?.category ? `${engineError ?? ''} ` : ''}
            {engineFailure?.canRebuild
              ? 'Rebuilding keeps the damaged file, set aside under a new name, and starts a fresh cache. Searching is paused until then.'
              : 'Your saved results are still here.'}
          </ErrorBanner>
        )}
        {companyList?.failed && (
          <p className="flex flex-wrap items-center gap-x-2 px-6 py-0.5 text-xs text-base-content/70" role="status">
            <span>Could not download the company list. Searches still use the other sources.</span>
            <button type="button" className="link link-primary" onClick={companyList.retry}>
              Try again
            </button>
          </p>
        )}
        {cacheNotice && (
          <div className="alert alert-info alert-soft mt-3 text-sm" role="status">
            {cacheNotice}
          </div>
        )}
        {scanning && (
          // A named group, not role="status": a status region mounted together with its text is
          // often not spoken, and the always-mounted app announcer already speaks start/progress/finish.
          <div className="alert alert-info mt-3 flex items-center gap-3 text-sm" role="group" aria-label="Scan progress">
            <span className="loading loading-spinner loading-xs flex-none" aria-hidden="true" />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <span>
                {showLiveResults
                  ? `Scan in progress. ${liveProgressCount.toLocaleString()} new ${liveProgressCount === 1 ? 'match' : 'matches'} so far. Jobs appear here as they are found.`
                  : hasReport
                  ? `Scan in progress. Showing previous results. ${liveProgressCount.toLocaleString()} new ${liveProgressCount === 1 ? 'match' : 'matches'} so far.`
                  : 'Scan in progress. This can take a few minutes.'}
              </span>
              <ScanProgressPanel status={scanStatus} now={scanNow} stopping={stopping} onStop={() => void handleStopScan()} />
            </div>
            {hasReport && (
              <button
                type="button"
                className="btn btn-outline btn-xs flex-none"
                onClick={() => setViewingSaved((current) => !current)}
              >
                {showLiveResults ? 'Show previous results' : `Show current search (${liveProgressCount.toLocaleString()})`}
              </button>
            )}
          </div>
        )}
        {planUnreadable && (
          <WarningBanner className="mt-3" role="status">
            {planUnreadable} Searches use only what you type. Open "What you are looking for" to start a new plan; the old
            file is kept as a backup.
          </WarningBanner>
        )}
        {planStatusNotice && !scanning && (
          <WarningBanner className="mt-3" role="status">
            {planStatusNotice}
          </WarningBanner>
        )}
        {planCoverageNotice && !scanning && (
          <WarningBanner className="mt-3" role="status">
            {planCoverageNotice}
          </WarningBanner>
        )}
        {zeroMatchNotice && !scanning && zeroMatchNotice.keptPrevious && (
          <div className="alert alert-info alert-soft mt-3 flex items-center justify-between gap-3 text-sm" role="status">
            <span>
              No match this time. Checked {zeroMatchNotice.checked.toLocaleString()} listings. Try fewer words or a
              related title. Your previous results are still shown.
            </span>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setZeroMatchNotice(undefined)}>
              Dismiss
            </button>
          </div>
        )}
        {stopNotice && !scanning && (
          <div className="alert alert-info alert-soft mt-3 flex items-center justify-between gap-3 text-sm" role="status">
            <span>{stopNotice}</span>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setStopNotice(undefined)}>
              Dismiss
            </button>
          </div>
        )}
        {scanError && (
          <ErrorBanner
            className="mt-3"
            action={
              <button
                type="button"
                className="btn btn-outline btn-xs ml-auto flex-none"
                onClick={() => void runScan()}
                disabled={busy}
              >
                Retry
              </button>
            }
          >
            Search failed.
            <details className="mt-1 text-xs">
              <summary className="cursor-pointer">Details</summary>
              <p className="mt-1 break-words">{scanError}</p>
            </details>
          </ErrorBanner>
        )}
        {scanGuard && (
          <div className="alert alert-warning alert-soft mt-3 flex items-center justify-between gap-3 text-sm" role="alert">
            <span>{scanGuard}</span>
            {hasReport && (
              <button
                type="button"
                className="btn btn-warning btn-sm"
                onClick={() => {
                  setAppliedFilters(filters);
                  setPage(0);
                  setListScrollTop(0);
                  setDetailScrollTop(0);
                  setScanGuard(undefined);
                }}
              >
                Show saved results
              </button>
            )}
          </div>
        )}
        {scanIncomplete && (
          <WarningBanner className="mt-3" role="status">
            Showing the first {scanBounds.resultCap?.toLocaleString() ?? BROWSE_ALL_RESULT_CAP.toLocaleString()} jobs only.
          </WarningBanner>
        )}
        {loadError && (
          <ErrorBanner
            className="mt-3"
            action={
              <button
                type="button"
                className="btn btn-outline btn-xs ml-auto flex-none"
                onClick={retryLoad}
                disabled={busy}
              >
                Retry
              </button>
            }
          >
            {loadError}
          </ErrorBanner>
        )}
      </div>

      {hydrating && !hasReport ? (
        <>
          <div className="alert alert-info mx-6 mt-3 text-sm">
            <span className="loading loading-spinner loading-xs flex-none" aria-hidden="true" />
            Loading your results…
          </div>
          <SearchLoadingSkeleton />
        </>
      ) : scanning && !hasReport && !isStreamingPartial ? (
        // Nothing has come back from any source yet -- there is genuinely nothing to show, streamed
        // or otherwise, so this is still the plain loading state.
        <SearchLoadingSkeleton />
      ) : !hasReport && !isStreamingPartial && applyWorkspacePane ? (
        // Opened from the notification before any search: the workspace still opens in place.
        <div className="mt-3 flex min-h-0 flex-1">{applyWorkspacePane}</div>
      ) : !hasReport && !isStreamingPartial ? (
        // A running scan never lands here: it shows its own live list from the start, at zero rows
        // until a source answers, so this is only the before-any-search state.
        <div className="min-h-0 flex-1 px-6">
          <EmptyState
            illustration={emptySearchIllustration}
            title="No search yet"
            description={
              engineState === 'unavailable'
                ? 'Searching is paused until the job cache works again. See the message above.'
                : 'Enter a role and search to find jobs.'
            }
            action={
              engineState === 'unavailable' || emptyStateRoles.length === 0 ? undefined : (
                <div className="flex flex-wrap justify-center gap-2">
                  {emptyStateRoles.map((role, index) => (
                    <button
                      key={role}
                      ref={index === 0 ? firstRoleButtonRef : undefined}
                      className={`btn btn-sm ${index === 0 ? 'btn-primary' : 'btn-outline'}`}
                      type="button"
                      onClick={() => handleRoleSearch(role)}
                      disabled={busy}
                    >
                      Search for {role}
                    </button>
                  ))}
                  {/* The toolbar hint already offers this while the field is empty. */}
                  {filters.query.trim() && (
                    <button className="btn btn-ghost btn-sm" type="button" onClick={handleBrowseAll} disabled={busy}>
                      Browse all vacancies
                    </button>
                  )}
                </div>
              )
            }
          />
        </div>
      ) : (
        // Never dimmed while a rescan is in flight (issue #363): a page-wide "looks disabled" opacity
        // over a pane that stays fully interactive is exactly the misleading state the issue reported.
        // The results/detail pane always shows real, currently-safe data -- the saved report, or the
        // scan's own live rows once `showLiveResults` switches the list over -- and every action that
        // is not safe for the exact selected row (a provisional row's Prepare application, above all)
        // is gated per-row via `VacancyDetail`'s own `prepareAvailable`/`result.provisional`, not by
        // dimming the whole pane.
        <>
          {profileNotConfigured && (
            <div className="alert alert-warning alert-soft mx-6 mt-3 flex items-center justify-between gap-3 text-sm" role="status">
              <span>
                Results are not ranked for you yet. Fill in what you are looking for to see how well each job fits.
              </span>
              <button type="button" className="btn btn-warning btn-sm" onClick={() => setProfileEditorOpen(true)}>
                Fill it in
              </button>
            </div>
          )}
          {reportNeedsRescore && (
            <div className="alert alert-warning alert-soft mx-6 mt-3 flex items-center justify-between gap-3 text-sm" role="status">
              <span>
                These results were found before what you are looking for was saved. Search again to score them.
              </span>
              <button type="button" className="btn btn-warning btn-sm" onClick={handleRescore} disabled={busy || !currentProfileScanQuery}>
                Search again
              </button>
            </div>
          )}
          {profileScoringUnknown && (
            <WarningBanner className="mx-6 mt-3" role="status">
              Could not check what you are looking for.
            </WarningBanner>
          )}
          <div
            className={`mt-3 flex min-h-0 flex-1 short:mt-2 ${singlePane ? 'flex-col px-6' : 'flex-row'}`}
            aria-busy={scanning}
          >
            {showListPane && (
              <SearchResultList
                results={pageItems}
                totalCount={results.length}
                selectedKey={selectedKey}
                onSelect={handleSelect}
                savedKeys={savedKeys}
                liveness={liveness}
                summary={summary}
                scanActive={scanning}
                checkedCount={worldwideReport?.statistics.rawRowsFetched ?? worldwideReport?.statistics.discoveryListings}
                unscoredCount={unscoredCount}
                page={page}
                pageCount={pageCount}
                onPageChange={(nextPage) => {
                  if (showLiveResults) livePickRef.current = null;
                  setPage(nextPage);
                  setListScrollTop(0);
                }}
                scrollTop={listScrollTop}
                onScrollTopChange={setListScrollTop}
                split={!singlePane}
                id={RESULT_LIST_ID}
                {...(listWidth !== undefined ? { width: listWidth } : {})}
              />
            )}
            {showListPane && listWidth !== undefined && (
              <ResizeHandle
                label="Resize results list"
                controls={RESULT_LIST_ID}
                value={listWidth}
                min={LIST_MIN_PX}
                max={listMaxPx}
                onChange={setStoredListWidth}
                onReset={() => setStoredListWidth(null)}
                narrowerLabel="Narrower results list"
                widerLabel="Wider results list"
              />
            )}

            {showWorkspace && applyWorkspacePane ? (
              applyWorkspacePane
            ) : showDetailPane && selected ? (
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                {singlePane && (
                  <div className="flex-none border-b border-base-300 px-1 py-2">
                    <button type="button" className="btn btn-ghost btn-sm" onClick={handleBackToResults}>
                      <ArrowLeft size={14} aria-hidden="true" />
                      Back to results
                    </button>
                  </div>
                )}
              <VacancyDetail
                result={selected}
                defaultCvName={defaultCvName}
                saveState={saveState}
                prepareState={prepareState}
                prepareAvailable={!selected.provisional}
                {...(saveError ? { saveError } : {})}
                {...(prepareError ? { prepareError } : {})}
                onSave={() => void handleSave()}
                onPrepare={() => void handlePrepare()}
                onPrepareAnyway={() => void handlePrepare({ anyway: true })}
                {...(liveness.has(selected.key) ? { liveness: liveness.get(selected.key)! } : {})}
                livenessChecking={livenessChecking === selected.key}
                assistantOpen={assistantForKey === selected.key}
                onToggleAssistant={() =>
                  setAssistantForKey((current) => (current === selected.key ? null : selected.key))
                }
                scrollTop={detailScrollTop}
                onScrollTopChange={setDetailScrollTop}
                assistant={
                  <CvAssistant
                    vacancy={toVacancyLead(selected)}
                    onBackToVacancy={() => setAssistantForKey(null)}
                  />
                }
              />
              </div>
            ) : singlePane ? null : (
              // `min-h-0` for the same reason `SearchResultList`'s own scroll pane needs it (see
              // that file's comment): below `lg` this pane stacks in a column flex above/below
              // `SearchResultList`, and without an explicit `min-h-0` a flex child's minimum height
              // defaults to its content's, not zero. `EmptyState`'s own `min-h-64` (256px) plus its
              // icon/title/description content and padding is real, hard-minimum content here, so
              // without this the empty-state pane claimed that space first in the limited column
              // height and `SearchResultList` -- the only side that already had `min-h-0` -- absorbed
              // the shortage and collapsed to a sliver instead. `overflow-y-auto` lets this pane
              // scroll internally if it's ever shrunk below `EmptyState`'s own minimum, the same
              // shrink-and-scroll treatment `SearchResultList` and `VacancyDetail` both already get.
              <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
                <EmptyState
                  illustration={emptySearchIllustration}
                  title="Select a vacancy"
                  description="Pick a job from the list to see details."
                />
              </div>
            )}
          </div>
        </>
      )}

      {confirmBrowseAll && (
        <Dialog aria-labelledby="browse-all-title" boxClassName="max-w-lg" onClose={() => setConfirmBrowseAll(false)}>
          <h3 id="browse-all-title" className="text-base font-semibold">
            Browse all vacancies?
          </h3>
          <p className="mt-2 text-sm text-base-content/70">
            This searches without a role or filters. It can take longer and shows up to {BROWSE_ALL_RESULT_CAP.toLocaleString()} jobs.
          </p>
          <div className="modal-action">
            <button data-autofocus="" type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmBrowseAll(false)}>
              Cancel
            </button>
            <button type="button" className="btn btn-warning btn-sm" onClick={() => void runBrowseAllScan()}>
              Browse all vacancies
            </button>
          </div>
        </Dialog>
      )}

      {/* A quiet status strip, not a page footer: always visible without scrolling (this row sits
          outside the scrollable results/detail area above), for diagnostic/provenance metadata
          that's useful on demand but not worth greeting every visit with above the results. */}
      {sourceWarnings.length > 0 && (
        <div className="flex-none border-t border-base-300 px-6 pt-2">
          {/* Not folded into the collapsed list below: the person asked for this step, so its
              failure is said outright (#559). */}
          {aiWebSearchNotice && (
            <div className="flex flex-wrap items-center gap-2 text-sm text-warning" role="status" data-testid="ai-web-search-notice">
              <Info size={14} aria-hidden="true" />
              <span>{aiWebSearchNotice.message}</span>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => void copyScanLog()}>
                {copiedScanLogRunId === worldwideReport?.runId ? 'Copied' : 'Copy diagnostics'}
              </button>
            </div>
          )}
          {sourceWarnings.length > 0 && (
            <>
              <button
                type="button"
                className="btn btn-ghost btn-xs gap-1.5 text-warning"
                onClick={() => setSourceWarningsOpen((open) => !open)}
                aria-expanded={sourceWarningsOpen}
              >
                <Info size={14} aria-hidden="true" />
                Some sources could not be checked ({sourceWarnings.length})
              </button>
              {sourceWarningsOpen && sourceCoverage && (
                <div className="alert alert-warning alert-soft mt-1.5 block text-sm" role="status">
                  <p>{sourceCoverage.summary}</p>
                  <ul className="mt-2 space-y-1.5">
                    {sourceCoverage.groups.map((group) => (
                      <li key={group.kind}>
                        <span className="font-medium">{group.title}.</span> {group.description}
                        <span className="block text-xs text-base-content/70">
                          {group.providers.map((p) => p.count > 1 ? `${p.name} (${p.count} feeds)` : p.name).join(', ')}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {(sourceCoverage.rosterMissing && onOpenSearchProfile) || sourceCoverage.groups.some((group) => group.kind !== 'not_set_up') ? (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {sourceCoverage.rosterMissing && onOpenSearchProfile && (
                        // Opens Settings, where the company list is downloaded. Reuses the
                        // existing Settings navigation; it does not scroll to the section.
                        <button type="button" className="btn btn-warning btn-xs" onClick={onOpenSearchProfile}>
                          Download company list
                        </button>
                      )}
                      {sourceCoverage.groups.some((group) => group.kind !== 'not_set_up') && (
                        <div>
                          <button type="button" className="btn btn-outline btn-xs" onClick={handleSearch} disabled={busy || !filters.query.trim()}>
                            Retry with a new scan
                          </button>
                          {(busy || !filters.query.trim()) && (
                            <p className="mt-1 text-xs text-base-content/70">
                              {busy ? 'Scanning now' : 'Enter a role to retry'}
                            </p>
                          )}
                        </div>
                      )}
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => void copyScanLog()}>
                        {copiedScanLogRunId === worldwideReport?.runId ? 'Copied' : 'Copy diagnostics'}
                      </button>
                    </div>
                  ) : null}
                </div>
              )}
            </>
          )}
        </div>
      )}
      {skipUndo && (
        <UndoToast
          message={`Skipped ${skipUndo.role} at ${skipUndo.company}.`}
          onUndo={() => void handleUndoApplySkip()}
          onDismiss={() => setSkipUndo(null)}
          durationMs={SKIP_UNDO_MS}
          layerClassName="z-[1000]"
        />
      )}
    </div>
  );
}
