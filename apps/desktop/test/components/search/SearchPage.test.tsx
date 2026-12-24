import { StrictMode, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { DiscoveryVacancyAudit, GlobalRemoteReport, ScanProgressEvent } from '@open-vacancy-radar/vacancy-engine';
import { getEngineHealth } from '../../../src/engine-health.js';
import { activeProviderLimit, recordProviderLimit, resetProviderLimitsForTest } from '../../../src/provider-limits.js';
import { LiveAnnouncerProvider } from '../../../src/components/shell/index.js';
import {
  SearchPage,
  createSearchSessionState,
  type SearchSessionState,
} from '../../../src/components/search/index.js';
import type { SavedJobRecord, VacancyEngineStatus, VacancyRadarBridge } from '../../../src/window.js';
import type { ApplicationPipelineBridge } from '../../../electron/application-pipeline-types.js';
import { formatReportTimestamp } from '../../../src/components/search/results.js';
import { installBridges } from '../../cv-bridges.js';
import {
  DEFAULT_CANDIDATE_PROFILE,
  DEFAULT_SETTINGS,
  installVacancyRadarBridge,
  installWorkspaceBridge,
} from '../../workspace-bridge.js';

/** Secondary filters live behind the Filters button; open it once (a second click would close it). */
function openFilters() {
  const button = screen.getByRole('button', { name: /^Filters/ });
  if (button.getAttribute('aria-expanded') !== 'true') fireEvent.click(button);
}

function makeWorldwideVacancy(overrides: Partial<DiscoveryVacancyAudit> = {}): DiscoveryVacancyAudit {
  return {
    key: 'ww-1',
    provider: 'remotive',
    company: 'Acme Corp',
    title: 'Remote Frontend Engineer',
    url: 'https://example.invalid/jobs/ww-1',
    location: 'Worldwide',
    employmentType: 'full_time',
    currency: 'USD',
    salaryPeriod: 'year',
    advertisedMinimum: 120_000,
    annualizedMinimumUsd: 120_000,
    decision: 'official_review_candidate',
    reasons: ['Explicit frontend role'],
    contentHash: 'hash-ww-1',
    description: 'Join our fully-remote engineering team building the next generation of tooling.',
    postedAt: null,
    profileScore: 75,
    worldwideSponsorMatch: null,
    ...overrides,
  };
}

function makeWorldwideReport(
  vacancies: DiscoveryVacancyAudit[],
  discoverySources: GlobalRemoteReport['discoverySources'] = [],
): GlobalRemoteReport {
  return {
    runId: 'ww-run-1',
    generatedAt: '2026-08-29T11:00:00.000Z',
    profileVersion: 'global-remote-profile-v1',
    criteria: {
      role: 'frontend',
      fullyRemote: true,
      applicantLocation: 'anywhere-outside-us-nl',
      usCitizenshipRequired: false,
      minimumAnnualBaseUsd: 100_000,
      currency: 'USD',
    },
    statistics: {
      discoveryRequests: 1,
      discoveryListings: vacancies.length,
      discoveryUniqueListings: vacancies.length,
      discoveryOfficialReviewCandidates: vacancies.length,
      officialBoardsOrPagesAttempted: 0,
      officialRequests: 0,
      strictMatches: 0,
      manualReview: 0,
      nearMisses: 0,
      excludedOrInactive: 0,
      blockedOrErrored: 0,
      registrySources: 0,
      activeRegistrySources: 0,
      gatedRegistrySources: 0,
      manualOrProhibitedRegistrySources: 0,
    },
    sourceRegistry: [],
    discoverySources,
    strictMatches: [],
    manualReview: [],
    nearMisses: [],
    excludedOrInactive: [],
    blockedOrErrored: [],
    officialAudit: [],
    discoveryAudit: vacancies,
    methodology: [],
    attribution: [],
  };
}

/** A report that records the search it came from, the way a current scan does. */
function makeFocusedReport(
  vacancies: DiscoveryVacancyAudit[],
  requested: { role?: string; country?: string },
  mode: 'focused' | 'browse_all' = 'focused',
): GlobalRemoteReport {
  const source = {
    id: 'remotive:all',
    provider: 'remotive' as const,
    url: 'https://example.test/remotive',
    requests: 1,
    listings: vacancies.length,
    status: 'success' as const,
    error: null,
    networkAttempts: 1,
    retries: 0,
    complete: true,
    completenessReason: null,
    continuationCursor: null,
    focusedScan: { requested, applied: [], deferred: [], unsupported: [] },
  };
  return {
    ...makeWorldwideReport(vacancies, [source]),
    scanBounds: { mode, resultCap: null, resultCountBeforeCap: vacancies.length, complete: true, completenessReason: null },
  };
}

/**
 * Every bridge the page (and the CV assistant it can open) touches, with the vacancy engine
 * reported ready.
 */
function installAllBridges(overrides: Partial<VacancyRadarBridge> = {}): VacancyRadarBridge {
  installBridges();
  installWorkspaceBridge();
  (window as unknown as { applicationPipeline: ApplicationPipelineBridge }).applicationPipeline = {
    start: vi.fn(),
    startFromVacancy: vi.fn().mockResolvedValue({
      ok: true,
      attemptId: 'attempt-search-1',
      savedJobId: 'saved-search-1',
      created: true,
    }),
    retryTailoring: vi.fn(),
    useOriginalCv: vi.fn(),
    resume: vi.fn(),
    postingVerification: vi.fn(),
    verifyPosting: vi.fn(),
    refreshFromPosting: vi.fn(),
    attachLetter: vi.fn(),
  };
  return installVacancyRadarBridge({
    getStatus: vi.fn().mockResolvedValue({ ready: true } satisfies VacancyEngineStatus),
    ...overrides,
  });
}

function enterSearchQuery(value = 'frontend engineer') {
  fireEvent.change(screen.getByRole('searchbox', { name: 'Role or keywords' }), {
    target: { value },
  });
}

function SearchSessionHarness({ initialSession }: { initialSession: SearchSessionState }) {
  const [session, setSession] = useState(initialSession);
  return <SearchPage session={session} onSessionChange={setSession} />;
}

/**
 * A `vacancyRadar` bridge whose `onScanProgress` is a real, minimal pub/sub instead of the default
 * no-op stub: `emit(event)` delivers to every currently-subscribed `SearchPage`, and
 * `listenerCount()`/`unsubscribeFns` let a test assert exactly one live subscription per mount
 * (issue #252's "does not break or duplicate the progress subscription" acceptance criterion).
 */
function installProgressCapturingBridge(overrides: Partial<VacancyRadarBridge> = {}): {
  bridge: VacancyRadarBridge;
  emit: (event: ScanProgressEvent) => void;
  listenerCount: () => number;
  unsubscribeFns: ReturnType<typeof vi.fn>[];
} {
  const listeners: Array<(event: ScanProgressEvent) => void> = [];
  const unsubscribeFns: ReturnType<typeof vi.fn>[] = [];
  const onScanProgress = vi.fn((callback: (event: ScanProgressEvent) => void) => {
    listeners.push(callback);
    const unsubscribe = vi.fn(() => {
      const index = listeners.indexOf(callback);
      if (index >= 0) listeners.splice(index, 1);
    });
    unsubscribeFns.push(unsubscribe);
    return unsubscribe;
  });
  const bridge = installAllBridges({ onScanProgress, ...overrides });
  return {
    bridge,
    emit: (event) => listeners.forEach((listener) => listener(event)),
    listenerCount: () => listeners.length,
    unsubscribeFns,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SearchPage', () => {
  it('restores salary criteria from the shared session and submits them with a scan', async () => {
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(null),
      runScan: vi.fn().mockResolvedValue(makeWorldwideReport([])),
    });
    const initialSession = createSearchSessionState();
    initialSession.filters = {
      ...initialSession.filters,
      query: 'frontend engineer',
      salaryMinimum: '60 000',
      salaryCurrency: 'EUR',
      includeUnknownSalary: false,
    };
    initialSession.appliedFilters = { ...initialSession.filters };

    render(<SearchSessionHarness initialSession={initialSession} />);

    openFilters();
    expect(screen.getByLabelText('Minimum annual salary')).toHaveValue('60 000');
    expect(screen.getByLabelText('Include jobs with no salary')).not.toBeChecked();

    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Search' })[0]!).toBeEnabled());
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    await waitFor(() =>
      expect(bridge.runScan).toHaveBeenCalledWith({
        mode: 'query',
        query: 'frontend engineer',
        salary: { minimumAnnual: '60 000', currency: 'EUR', includeUnknown: false },
      }),
    );
  });

  it('issue #398: the AI web search toggle stays disabled until a search profile is configured', async () => {
    installAllBridges({ runScan: vi.fn().mockResolvedValue(makeWorldwideReport([])) });
    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

    const toggle = screen.getByRole('checkbox', { name: 'Also search the web with AI' });
    expect(toggle).toBeDisabled();
    expect(toggle).not.toBeChecked();
  });

  it('issue #398: the AI web search toggle is enabled once a search profile is configured, and threads aiWebDiscovery: true into the scan request', async () => {
    const bridge = installAllBridges({
      runScan: vi.fn().mockResolvedValue(makeWorldwideReport([])),
      getSearchProfile: vi.fn().mockResolvedValue({
        ...DEFAULT_CANDIDATE_PROFILE,
        targetRoles: ['Frontend Engineer'],
      }),
    });
    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

    const toggle = await screen.findByRole('checkbox', { name: 'Also search the web with AI' });
    await waitFor(() => expect(toggle).toBeEnabled());

    fireEvent.click(toggle);
    expect(toggle).toBeChecked();

    enterSearchQuery('frontend engineer');
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    await waitFor(() =>
      expect(bridge.runScan).toHaveBeenCalledWith({
        mode: 'query',
        query: 'frontend engineer',
        aiWebDiscovery: true,
      }),
    );
  });

  it('issue #398: the AI web search toggle is a true no-op when left off -- the scan request carries no aiWebDiscovery field at all', async () => {
    const bridge = installAllBridges({
      runScan: vi.fn().mockResolvedValue(makeWorldwideReport([])),
      getSearchProfile: vi.fn().mockResolvedValue({
        ...DEFAULT_CANDIDATE_PROFILE,
        targetRoles: ['Frontend Engineer'],
      }),
    });
    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Also search the web with AI' })).toBeEnabled());

    enterSearchQuery('frontend engineer');
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    await waitFor(() =>
      expect(bridge.runScan).toHaveBeenCalledWith({ mode: 'query', query: 'frontend engineer' }),
    );
    const [request] = (bridge.runScan as ReturnType<typeof vi.fn>).mock.calls[0] as [Record<string, unknown>];
    expect('aiWebDiscovery' in request).toBe(false);
  });

  it('issue #398: browse-all also threads the AI web search toggle through as a scan-time option', async () => {
    const bridge = installAllBridges({
      runScan: vi.fn().mockResolvedValue(makeWorldwideReport([])),
      getSearchProfile: vi.fn().mockResolvedValue({
        ...DEFAULT_CANDIDATE_PROFILE,
        targetRoles: ['Frontend Engineer'],
      }),
    });
    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

    const toggle = await screen.findByRole('checkbox', { name: 'Also search the web with AI' });
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);

    fireEvent.click(screen.getAllByRole('button', { name: 'Browse all vacancies' })[0]!);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Browse all vacancies' }));

    await waitFor(() =>
      expect(bridge.runScan).toHaveBeenCalledWith({ mode: 'browse_all', aiWebDiscovery: true }),
    );
  });

  describe('empty state suggestions (#636)', () => {
    it('shows one button per target role, at most three, and starts that search on click', async () => {
      const bridge = installAllBridges({
        runScan: vi.fn().mockResolvedValue(makeWorldwideReport([])),
        getSearchProfile: vi.fn().mockResolvedValue({
          ...DEFAULT_CANDIDATE_PROFILE,
          targetRoles: ['Frontend Engineer', 'UX Engineer', 'Web Developer', 'Fourth Role'],
        }),
      });
      render(<SearchPage />);

      const buttons = await screen.findAllByRole('button', { name: /^Search for / });
      expect(buttons.map((button) => button.textContent)).toEqual([
        'Search for Frontend Engineer',
        'Search for UX Engineer',
        'Search for Web Developer',
      ]);
      // One Browse all only: the toolbar hint while the field is empty.
      expect(screen.getAllByRole('button', { name: 'Browse all vacancies' })).toHaveLength(1);
      expect(bridge.runScan).not.toHaveBeenCalled();

      fireEvent.click(buttons[1]!);
      await waitFor(() => expect(bridge.runScan).toHaveBeenCalledWith({ mode: 'query', query: 'UX Engineer' }));
      expect(screen.getByRole('searchbox', { name: 'Role or keywords' })).toHaveValue('UX Engineer');
    });

    it('with no profile shows no role buttons and no disabled duplicate Search button', async () => {
      const bridge = installAllBridges({ runScan: vi.fn() });
      render(<SearchPage />);
      await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

      expect(screen.queryByRole('button', { name: /^Search for / })).not.toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: 'Browse all vacancies' })).toHaveLength(1);
      expect(screen.getAllByRole('button', { name: 'Search' })).toHaveLength(1);
      expect(screen.getByText(/enter a role and search to find jobs/i)).toBeInTheDocument();
      expect(bridge.runScan).not.toHaveBeenCalled();
    });

    it('a handoff fills the field and focuses the role button without starting a scan', async () => {
      const bridge = installAllBridges({
        runScan: vi.fn(),
        getSearchProfile: vi.fn().mockResolvedValue({ ...DEFAULT_CANDIDATE_PROFILE, targetRoles: ['Frontend Engineer'] }),
      });
      render(<SearchPage handoff={{ role: 'Frontend Engineer', id: 1 }} />);

      const button = await screen.findByRole('button', { name: 'Search for Frontend Engineer' });
      await waitFor(() => expect(button).toHaveFocus());
      expect(screen.getByRole('searchbox', { name: 'Role or keywords' })).toHaveValue('Frontend Engineer');
      expect(bridge.runScan).not.toHaveBeenCalled();
    });
  });

  it('blocks a blank or whitespace-only query before any scan request', async () => {
    const bridge = installAllBridges({ runScan: vi.fn() });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

    expect(screen.getAllByRole('button', { name: 'Search' })[0]!).toBeDisabled();
    expect(screen.getAllByRole('button', { name: 'Search' })[0]!).toBeDisabled();
    expect(screen.getByText(/enter a role to search/i)).toBeInTheDocument();

    enterSearchQuery('   ');
    expect(screen.getAllByRole('button', { name: 'Search' })[0]!).toBeDisabled();
    expect(screen.getAllByRole('button', { name: 'Search' })[0]!).toBeDisabled();
    expect(bridge.runScan).not.toHaveBeenCalled();
  });

  it('keeps an existing report browseable when the query is cleared', async () => {
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
      runScan: vi.fn(),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));

    enterSearchQuery('   ');
    expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Search' })[0]!).toBeDisabled();
    expect(bridge.runScan).not.toHaveBeenCalled();
  });

  it('hydrates the report on mount without starting a scan', async () => {
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
    });

    render(<SearchPage />);

    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));
    expect(bridge.getReport).toHaveBeenCalledTimes(1);
    // Viewing a stored report must never cost a live scan.
    expect(bridge.runScan).not.toHaveBeenCalled();
  });

  describe('single-pane flow on a narrow page (#451)', () => {
    function stubPageWidth(width: number) {
      class FakeResizeObserver {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe(target: Element) {
          this.callback([{ target, contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver);
        }
        unobserve() {}
        disconnect() {}
      }
      vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    }
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    function twoVacancies() {
      return makeWorldwideReport([
        makeWorldwideVacancy({ key: 'a', title: 'Alpha Engineer', url: 'https://example.invalid/a' }),
        makeWorldwideVacancy({ key: 'b', title: 'Beta Engineer', url: 'https://example.invalid/b' }),
      ]);
    }

    it('shows the list or the detail, never both, and keeps the selection across the switch', async () => {
      stubPageWidth(700);
      installAllBridges({ getReport: vi.fn().mockResolvedValue(twoVacancies()) });
      render(<SearchPage />);

      expect(await screen.findByLabelText('Vacancy results')).toBeInTheDocument();
      expect(screen.queryByLabelText('Vacancy details')).not.toBeInTheDocument();

      fireEvent.click(await screen.findByRole('button', { name: /beta engineer/i }));

      expect(screen.queryByLabelText('Vacancy results')).not.toBeInTheDocument();
      expect(screen.getByLabelText('Vacancy details')).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 2, name: 'Beta Engineer' })).toHaveFocus();

      fireEvent.click(screen.getByRole('button', { name: 'Back to results' }));

      expect(screen.getByLabelText('Vacancy results')).toBeInTheDocument();
      expect(screen.queryByLabelText('Vacancy details')).not.toBeInTheDocument();
      // Back returns to the row that was open, still marked as the current one.
      const row = screen.getByRole('button', { name: /beta engineer/i });
      expect(row).toHaveFocus();
      expect(row).toHaveAttribute('aria-current', 'true');
    });

    it('keeps both panes side by side when the page is wide enough', async () => {
      stubPageWidth(1000);
      installAllBridges({ getReport: vi.fn().mockResolvedValue(twoVacancies()) });
      render(<SearchPage />);

      expect(await screen.findByLabelText('Vacancy results')).toBeInTheDocument();
      fireEvent.click(await screen.findByRole('button', { name: /beta engineer/i }));
      expect(screen.getByLabelText('Vacancy results')).toBeInTheDocument();
      expect(screen.getByLabelText('Vacancy details')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Back to results' })).not.toBeInTheDocument();
    });

    it('puts a keyboard-operable, clamped and remembered divider between the list and the detail', async () => {
      window.localStorage.removeItem('ovr.layout.searchListWidth.v1');
      stubPageWidth(1400);
      installAllBridges({ getReport: vi.fn().mockResolvedValue(twoVacancies()) });
      render(<SearchPage />);

      const handle = await screen.findByRole('separator', { name: 'Resize results list' });
      const list = document.getElementById(handle.getAttribute('aria-controls')!)!;
      expect(list).toContainElement(await screen.findByLabelText('Vacancy results'));
      expect(handle).toHaveAttribute('aria-orientation', 'vertical');
      // Default: the old 40%-up-to-448px width; the detail keeps at least 420px of the 1400px page.
      expect(handle).toHaveAttribute('aria-valuenow', '448');
      expect(handle).toHaveAttribute('aria-valuemin', '320');
      expect(handle).toHaveAttribute('aria-valuemax', '960');
      expect(list).toHaveStyle({ width: '448px' });

      fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true });
      expect(list).toHaveStyle({ width: '384px' });
      expect(window.localStorage.getItem('ovr.layout.searchListWidth.v1')).toBe('384');
      fireEvent.keyDown(handle, { key: 'Home' });
      expect(handle).toHaveAttribute('aria-valuenow', '320');
      fireEvent.keyDown(handle, { key: 'End' });
      expect(handle).toHaveAttribute('aria-valuenow', '960');

      fireEvent.doubleClick(handle);
      expect(handle).toHaveAttribute('aria-valuenow', '448');
      expect(window.localStorage.getItem('ovr.layout.searchListWidth.v1')).toBeNull();
    });

    it('grows the default list width on an ultrawide page and clamps a remembered width to the page', async () => {
      window.localStorage.setItem('ovr.layout.searchListWidth.v1', '5000');
      stubPageWidth(2300);
      installAllBridges({ getReport: vi.fn().mockResolvedValue(twoVacancies()) });
      render(<SearchPage />);

      const handle = await screen.findByRole('separator', { name: 'Resize results list' });
      expect(handle).toHaveAttribute('aria-valuenow', '960');
      fireEvent.doubleClick(handle);
      // A quarter of the 2300px page instead of the 448px cap used on ordinary windows.
      expect(handle).toHaveAttribute('aria-valuenow', '575');
    });

    it('has no divider in the single-pane layout', async () => {
      stubPageWidth(700);
      installAllBridges({ getReport: vi.fn().mockResolvedValue(twoVacancies()) });
      render(<SearchPage />);

      await screen.findByLabelText('Vacancy results');
      expect(screen.queryByRole('separator')).not.toBeInTheDocument();
      fireEvent.click(await screen.findByRole('button', { name: /beta engineer/i }));
      expect(screen.queryByRole('separator')).not.toBeInTheDocument();
    });

    it('has no Scan details line on a narrow page', async () => {
      stubPageWidth(700);
      installAllBridges({ getReport: vi.fn().mockResolvedValue(twoVacancies()) });
      render(<SearchPage />);

      await screen.findByLabelText('Vacancy results');
      expect(screen.queryByText(/Scan details/)).not.toBeInTheDocument();
      // No separate stats line above the list; the list header carries the role and date (#538).
      expect(screen.getAllByText(/ · searched /)).toHaveLength(1);
    });
  });

  describe('detail follows the list (#562)', () => {
    it('shows the empty state instead of a vacancy that is not on the visible page', async () => {
      const vacancies = Array.from({ length: 30 }, (_, index) =>
        makeWorldwideVacancy({ key: `page-vacancy-${index}`, title: `Paged Engineer ${index}` }),
      );
      installAllBridges({ getReport: vi.fn().mockResolvedValue(makeWorldwideReport(vacancies)) });
      render(<SearchPage />);

      await screen.findByLabelText('Vacancy results');
      const detail = await screen.findByLabelText('Vacancy details');
      expect(within(detail).getAllByText(/Paged Engineer/).length).toBeGreaterThan(0);

      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      await waitFor(() => expect(screen.queryByLabelText('Vacancy details')).not.toBeInTheDocument());
      expect(screen.getByRole('heading', { name: 'Select a vacancy' })).toBeInTheDocument();
    });
  });

  describe('scan progress and Stop (#459)', () => {
    it('shows source groups finished, elapsed time and rows found from the main process, with an honest time range', async () => {
      let resolveScan: (report: GlobalRemoteReport) => void = () => {};
      installAllBridges({
        getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
        runScan: vi.fn().mockReturnValue(new Promise((resolve) => { resolveScan = resolve; })),
        getScanProgress: vi.fn().mockResolvedValue({
          scanning: true, scanId: 'scan-1', startedAt: Date.now() - 102_000, sourcesDone: 4, sourcesTotal: 11, vacanciesSoFar: 212,
        }),
      });
      render(<SearchPage />);
      await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));

      enterSearchQuery('Role');
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));

      expect(await screen.findByText('Checked 4 of 11 source groups')).toBeInTheDocument();
      expect(screen.getByText('212 listings checked')).toBeInTheDocument();
      expect(screen.getByText(/1:4\d elapsed|1:5\d elapsed/)).toBeInTheDocument();
      expect(screen.getByText(/usually takes 2 to 5 minutes/i)).toBeInTheDocument();
      expect(screen.getByRole('progressbar', { name: 'Scan progress' })).toHaveAttribute('value', '36');
      expect(screen.queryByText(/about ten seconds/i)).not.toBeInTheDocument();
      resolveScan(makeWorldwideReport([makeWorldwideVacancy()]));
    });

    it('shows the AI web search step state while the scan runs (#559)', async () => {
      let resolveScan: (report: GlobalRemoteReport) => void = () => {};
      installAllBridges({
        getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
        runScan: vi.fn().mockReturnValue(new Promise((resolve) => { resolveScan = resolve; })),
        getScanProgress: vi.fn().mockResolvedValue({
          scanning: true, scanId: 'scan-ai', startedAt: Date.now(), aiWebSearch: 'running',
        }),
      });
      render(<SearchPage />);
      await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));

      enterSearchQuery('Role');
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));

      expect(await screen.findByTestId('ai-web-search-step')).toHaveTextContent('AI web search: running');
      resolveScan(makeWorldwideReport([makeWorldwideVacancy()]));
    });

    it('shows a compact description of what the active run was asked to look for (#684)', async () => {
      let resolveScan: (report: GlobalRemoteReport) => void = () => {};
      installAllBridges({
        getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
        runScan: vi.fn().mockReturnValue(new Promise((resolve) => { resolveScan = resolve; })),
        getScanProgress: vi.fn().mockResolvedValue({
          scanning: true,
          scanId: 'scan-intent',
          startedAt: Date.now(),
          intent: 'Role: UI engineer · Country: Germany · Minimum salary: EUR 65,000 a year',
        }),
      });
      render(<SearchPage />);
      await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));

      enterSearchQuery('UI engineer');
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));

      expect(await screen.findByTestId('scan-intent')).toHaveTextContent(
        'Searching for: Role: UI engineer · Country: Germany · Minimum salary: EUR 65,000 a year',
      );
      resolveScan(makeWorldwideReport([makeWorldwideVacancy()]));
    });

    it('stops the exact run, keeps the previous report, and says so instead of reporting a failure', async () => {
      let rejectScan: (error: Error) => void = () => {};
      const cancelScan = vi.fn().mockImplementation(async () => {
        rejectScan(new Error("Error invoking remote method 'vacancy:run-scan': ScanCancelledError: The scan was stopped."));
        return { cancelled: true };
      });
      const bridge = installAllBridges({
        getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
        runScan: vi.fn().mockReturnValue(new Promise((_resolve, reject) => { rejectScan = reject; })),
        getScanProgress: vi.fn().mockResolvedValue({ scanning: true, scanId: 'scan-42', startedAt: Date.now(), sourcesDone: 1, sourcesTotal: 11, vacanciesSoFar: 3 }),
        cancelScan,
      });
      render(<SearchPage />);
      await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));

      enterSearchQuery('Role');
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Stop scan' }));

      await waitFor(() => expect(cancelScan).toHaveBeenCalledWith('scan-42'));
      expect(await screen.findByText('Scan stopped. Your previous report is unchanged.')).toBeInTheDocument();
      expect(screen.queryByText(/scan failed/i)).not.toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      // The saved report is still on screen.
      expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0);
      expect(bridge.getReport).toHaveBeenCalled();
    });

    it('does not offer Stop until the main process has named the run', async () => {
      installAllBridges({
        getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
        runScan: vi.fn().mockReturnValue(new Promise(() => {})),
        getScanProgress: vi.fn().mockResolvedValue({ scanning: true }),
      });
      render(<SearchPage />);
      await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));
      enterSearchQuery('Role');
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      expect(await screen.findByRole('button', { name: 'Stop scan' })).toBeDisabled();
    });
  });

  it('reattaches to a scan already running on mount, instead of looking idle', async () => {
    // Real regression: the Search page's own `scanning` state is component-local, so it used to
    // reset to false every time this page (re)mounted -- including after the user navigated away
    // from Search mid-scan and back. The scan itself runs entirely in the main process and knows
    // nothing about the renderer's page lifecycle, so it kept running regardless; the page just
    // stopped knowing about it, looked idle, and then failed outright with "a vacancy scan is
    // already running" the moment the user clicked Search again.
    const getScanStatus = vi
      .fn()
      .mockResolvedValueOnce({ scanning: true })
      .mockResolvedValueOnce({ scanning: true })
      .mockResolvedValue({ scanning: false });
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(null),
      getScanStatus,
    });

    render(<SearchPage />);

    await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());
    // Search itself is blocked while reattached to that scan -- no way to double-trigger it.
    expect(screen.getAllByRole('button', { name: 'Search' })[0]!).toBeDisabled();
    expect(bridge.runScan).not.toHaveBeenCalled();

    vi.mocked(bridge.getReport).mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()]));

    await waitFor(() => expect(getScanStatus).toHaveBeenCalledTimes(3), { timeout: 10_000 });
    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0), {
      timeout: 10_000,
    });
    expect(screen.queryByText(/searching job sites/i)).not.toBeInTheDocument();
  }, 15_000);

  it('a scan-already-running rejection stays in the scanning state instead of reporting itself as a failure', async () => {
    // The narrow race this is a safety net for: the reattachment check above found no scan in
    // flight, the user clicked Search, and it lost a race to a scan that started in between.
    const getScanStatus = vi
      .fn()
      .mockResolvedValueOnce({ scanning: false }) // the mount-time reattachment check
      .mockResolvedValueOnce({ scanning: true }) // still going, once runScan's own poll starts
      .mockResolvedValue({ scanning: false });
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
      runScan: vi.fn().mockRejectedValue(new Error('a vacancy scan is already running')),
      getScanStatus,
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));

    enterSearchQuery('Role');
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());
    expect(screen.queryByText(/search failed/i)).not.toBeInTheDocument();

    let resolveFinalReport: (report: GlobalRemoteReport) => void = () => {};
    vi.mocked(bridge.getReport).mockReturnValue(new Promise((resolve) => {
      resolveFinalReport = resolve;
    }));

    await waitFor(() => expect(bridge.getReport).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    expect(screen.getAllByRole('button', { name: 'Search' })[0]!).toBeDisabled();

    resolveFinalReport({
      ...makeWorldwideReport([makeWorldwideVacancy({ title: 'Rescanned Role' })]),
      runId: 'ww-run-2',
      generatedAt: '2026-08-29T12:00:00.000Z',
    });

    await waitFor(() => expect(screen.getAllByText('Rescanned Role').length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(screen.queryByText(/searching job sites/i)).not.toBeInTheDocument();
  }, 15_000);

  it('reflects a background scan that finished while the window was hidden, once it becomes visible again', async () => {
    // #195: a scan can run and finish entirely while the window is hidden (minimized to tray).
    // The mount-time reattachment effect only reattaches to a scan that is *still* running, so it
    // does nothing here -- this is a genuinely separate code path (a `visibilitychange` listener)
    // that must unconditionally re-fetch the report, not just re-check whether a scan is ongoing.
    const getScanStatus = vi.fn().mockResolvedValue({ scanning: false });
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
      getReportSummary: vi.fn().mockResolvedValue({ runId: 'ww-run-1', generatedAt: '2026-08-29T11:00:00.000Z', vacancyCount: 1 }),
      getScanStatus,
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));

    // A background scan completed while hidden: the stored report now has a different result.
    vi.mocked(bridge.getReport).mockResolvedValue(
      makeWorldwideReport([makeWorldwideVacancy({ title: 'Freshly Scanned Role' })]),
    );
    vi.mocked(bridge.getReportSummary).mockResolvedValue({
      runId: 'ww-run-2',
      generatedAt: '2026-08-29T12:00:00.000Z',
      vacancyCount: 1,
    });

    document.dispatchEvent(new Event('visibilitychange'));

    await waitFor(() => expect(screen.getAllByText('Freshly Scanned Role').length).toBeGreaterThan(0));
    // No scan was triggered to get here -- purely a re-fetch of the already-finished report.
    expect(bridge.runScan).not.toHaveBeenCalled();
  });

  it('requires confirmation before a browse-all scan starts', async () => {
    const bridge = installAllBridges({
      runScan: vi.fn().mockResolvedValue(
        makeWorldwideReport([makeWorldwideVacancy()], []),
      ),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Browse all vacancies' }));
    const dialog = screen.getByRole('dialog', { name: /browse all vacancies/i });
    expect(within(dialog).getByText(/shows up to 5,000 jobs/i)).toBeInTheDocument();
    expect(bridge.runScan).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: /browse all vacancies/i })).not.toBeInTheDocument();
    expect(bridge.runScan).not.toHaveBeenCalled();
  });

  it('runs an explicitly confirmed browse-all scan and renders incomplete cap state', async () => {
    const cappedReport = makeWorldwideReport([makeWorldwideVacancy()], []);
    cappedReport.scanBounds = {
      mode: 'browse_all',
      resultCap: 5_000,
      resultCountBeforeCap: 5_001,
      complete: false,
      completenessReason: 'Browse-all result cap kept 5,000 of 5,001 discovered vacancies.',
    };
    const bridge = installAllBridges({
      runScan: vi.fn().mockResolvedValue(cappedReport),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Browse all vacancies' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Browse all vacancies' }));

    await waitFor(() => expect(bridge.runScan).toHaveBeenCalledWith({ mode: 'browse_all' }));
    expect(await screen.findByText(/showing the first 5,000 jobs only/i)).toBeInTheDocument();
    expect(screen.queryByText('Scan details')).not.toBeInTheDocument();
  });

  it('states in the confirmation dialog which scan criteria browse-all ignores and which local refinements still apply (issue #399)', async () => {
    installAllBridges({ runScan: vi.fn() });
    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Browse all vacancies' }));
    const dialog = screen.getByRole('dialog', { name: /browse all vacancies/i });
    expect(within(dialog).getByText(/searches without a role or filters/i)).toBeInTheDocument();
    expect(within(dialog).queryByText(/local display refinements/i)).not.toBeInTheDocument();
  });

  it('does not filter live rows or the final report by leftover scoped query/country/employment/salary/sponsor criteria during a browse-all scan (issue #399)', async () => {
    let resolveScan: (report: GlobalRemoteReport) => void = () => {};
    const scanPromise = new Promise<GlobalRemoteReport>((resolve) => {
      resolveScan = resolve;
    });
    const { emit } = installProgressCapturingBridge({ runScan: vi.fn().mockReturnValue(scanPromise) });

    const initialSession = createSearchSessionState();
    initialSession.filters = {
      ...initialSession.filters,
      country: 'Netherlands',
      employment: 'full_time',
      salaryMinimum: '500000',
      salaryCurrency: 'USD',
      includeUnknownSalary: false,
      sponsorOnly: true,
    };

    render(<SearchSessionHarness initialSession={initialSession} />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Browse all vacancies' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Browse all vacancies' }));
    await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());

    // A raw streamed batch, unfiltered by the backend: one row would satisfy every leftover
    // scoped criterion above (country/employment/salary/sponsor), the other satisfies none of
    // them. If any leftover criterion were still applied, the second row would be hidden live.
    emit({
      sourceId: 'himalayas',
      vacancies: [
        makeWorldwideVacancy({
          key: 'nl-match',
          title: 'Dutch Sponsor Role',
          location: 'Netherlands',
          employmentType: 'full_time',
          worldwideSponsorMatch: { legalName: 'Acme Technologies B.V.', kvkNumber: '01234567' },
          profileScore: null,
        }),
        makeWorldwideVacancy({
          key: 'uk-nomatch',
          title: 'UK Unmatched Role',
          location: 'United Kingdom',
          employmentType: 'part_time',
          worldwideSponsorMatch: null,
          advertisedMinimum: null,
          annualizedMinimumUsd: null,
          profileScore: null,
        }),
      ],
    });

    await waitFor(() => expect(screen.getAllByText('UK Unmatched Role').length).toBeGreaterThan(0));
    expect(screen.getAllByText('Dutch Sponsor Role').length).toBeGreaterThan(0);

    resolveScan(makeWorldwideReport([
      makeWorldwideVacancy({
        key: 'nl-match',
        title: 'Dutch Sponsor Role',
        location: 'Netherlands',
        employmentType: 'full_time',
        worldwideSponsorMatch: { legalName: 'Acme Technologies B.V.', kvkNumber: '01234567' },
      }),
      makeWorldwideVacancy({
        key: 'uk-nomatch',
        title: 'UK Unmatched Role',
        location: 'United Kingdom',
        employmentType: 'part_time',
        worldwideSponsorMatch: null,
        advertisedMinimum: null,
        annualizedMinimumUsd: null,
      }),
    ]));

    await waitFor(() => expect(screen.queryByText(/searching job sites/i)).not.toBeInTheDocument());
    // Same leftover criteria must stay ignored for the final saved report, not just the live view.
    expect(screen.getAllByText('UK Unmatched Role').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Dutch Sponsor Role').length).toBeGreaterThan(0);
  });

  it('preserves local source and posted-within refinements through a browse-all scan, live and in the final report (issue #399)', async () => {
    let resolveScan: (report: GlobalRemoteReport) => void = () => {};
    const scanPromise = new Promise<GlobalRemoteReport>((resolve) => {
      resolveScan = resolve;
    });
    const { emit } = installProgressCapturingBridge({ runScan: vi.fn().mockReturnValue(scanPromise) });

    const recentPostedAt = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();
    const stalePostedAt = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    const initialSession = createSearchSessionState();
    initialSession.filters = { ...initialSession.filters, source: 'himalayas', postedWithin: '7' };

    render(<SearchSessionHarness initialSession={initialSession} />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Browse all vacancies' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Browse all vacancies' }));
    await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());

    emit({
      sourceId: 'himalayas',
      vacancies: [
        makeWorldwideVacancy({
          key: 'himalayas-1', title: 'Himalayas Sourced Role', provider: 'himalayas', postedAt: recentPostedAt, profileScore: null,
        }),
        makeWorldwideVacancy({
          key: 'remotive-1', title: 'Remotive Sourced Role', provider: 'remotive', postedAt: recentPostedAt, profileScore: null,
        }),
        makeWorldwideVacancy({
          key: 'himalayas-stale', title: 'Stale Himalayas Role', provider: 'himalayas', postedAt: stalePostedAt, profileScore: null,
        }),
      ],
    });

    await waitFor(() => expect(screen.getAllByText('Himalayas Sourced Role').length).toBeGreaterThan(0));
    // Wrong source is dropped (source refinement preserved); right source but older than the
    // 7-day postedWithin refinement is also dropped (postedWithin refinement preserved too).
    expect(screen.queryByText('Remotive Sourced Role')).not.toBeInTheDocument();
    expect(screen.queryByText('Stale Himalayas Role')).not.toBeInTheDocument();

    resolveScan(makeWorldwideReport([
      makeWorldwideVacancy({ key: 'himalayas-1', title: 'Himalayas Sourced Role', provider: 'himalayas', postedAt: recentPostedAt }),
      makeWorldwideVacancy({ key: 'remotive-1', title: 'Remotive Sourced Role', provider: 'remotive', postedAt: recentPostedAt }),
      makeWorldwideVacancy({ key: 'himalayas-stale', title: 'Stale Himalayas Role', provider: 'himalayas', postedAt: stalePostedAt }),
    ]));

    await waitFor(() => expect(screen.queryByText(/searching job sites/i)).not.toBeInTheDocument());
    expect(screen.getAllByText('Himalayas Sourced Role').length).toBeGreaterThan(0);
    expect(screen.queryByText('Remotive Sourced Role')).not.toBeInTheDocument();
    expect(screen.queryByText('Stale Himalayas Role')).not.toBeInTheDocument();
  });

  it('stays in the scanning state instead of reporting a failure when a browse-all request loses a scan-lock race, without corrupting filters (issue #399)', async () => {
    // Mirrors the existing regression test for the plain-scan path ("a scan-already-running
    // rejection stays in the scanning state...") for runBrowseAllScan's own copy of the same
    // already-running branch (SearchPage.tsx), which was otherwise untested.
    const getScanStatus = vi
      .fn()
      .mockResolvedValueOnce({ scanning: false }) // the mount-time reattachment check
      .mockResolvedValueOnce({ scanning: true }) // still going, once runBrowseAllScan's own poll starts
      .mockResolvedValue({ scanning: false });
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(
        makeWorldwideReport([makeWorldwideVacancy({ key: 'de-1', title: 'Backend Engineer DE', location: 'Germany' })]),
      ),
      runScan: vi.fn().mockRejectedValue(new Error('a vacancy scan is already running')),
      getScanStatus,
    });
    const initialSession = createSearchSessionState();
    initialSession.filters = { ...initialSession.filters, country: 'Germany' };
    initialSession.appliedFilters = { ...initialSession.filters };

    render(<SearchSessionHarness initialSession={initialSession} />);
    await waitFor(() => expect(screen.getAllByText('Backend Engineer DE').length).toBeGreaterThan(0));

    fireEvent.click(screen.getByRole('button', { name: 'Browse all vacancies' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Browse all vacancies' }));

    await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());
    expect(screen.queryByText(/search failed/i)).not.toBeInTheDocument();
    expect(bridge.runScan).toHaveBeenCalledTimes(1);

    let resolveFinalReport: (report: GlobalRemoteReport) => void = () => {};
    vi.mocked(bridge.getReport).mockReturnValue(new Promise((resolve) => {
      resolveFinalReport = resolve;
    }));

    await waitFor(() => expect(bridge.getReport).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    // The losing attempt's own criteria did not overwrite the applied filters or the draft while
    // waiting for the real (winning) scan to finish.
    expect(screen.getByRole('combobox', { name: 'Country' })).toHaveValue('Germany');

    resolveFinalReport({
      ...makeWorldwideReport([makeWorldwideVacancy({ key: 'de-2', title: 'Rescanned Backend Role', location: 'Germany' })]),
      runId: 'ww-run-2',
      generatedAt: '2026-08-29T12:00:00.000Z',
    });

    await waitFor(() => expect(screen.getAllByText('Rescanned Backend Role').length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(screen.queryByText(/searching job sites/i)).not.toBeInTheDocument();
  }, 15_000);

  it('does not corrupt appliedFilters or the editable draft filters on a failed browse-all request (issue #399)', async () => {
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(
        makeWorldwideReport([makeWorldwideVacancy({ key: 'de-1', title: 'Backend Engineer DE', location: 'Germany' })]),
      ),
      runScan: vi.fn().mockRejectedValue(new Error('scan failed: network unreachable')),
    });
    const initialSession = createSearchSessionState();
    initialSession.filters = { ...initialSession.filters, country: 'Germany' };
    initialSession.appliedFilters = { ...initialSession.filters };

    render(<SearchSessionHarness initialSession={initialSession} />);
    await waitFor(() => expect(screen.getAllByText('Backend Engineer DE').length).toBeGreaterThan(0));
    expect(screen.getByRole('combobox', { name: 'Country' })).toHaveValue('Germany');

    fireEvent.click(screen.getByRole('button', { name: 'Browse all vacancies' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Browse all vacancies' }));

    await waitFor(() => expect(screen.getByText(/search failed/i)).toBeInTheDocument());
    expect(bridge.runScan).toHaveBeenCalledTimes(1);
    // The prior scoped report survives untouched: neither the applied filters that produced it nor
    // the editable draft were overwritten by this attempt's now-abandoned browse-all snapshot.
    expect(screen.getAllByText('Backend Engineer DE').length).toBeGreaterThan(0);
    expect(screen.getByRole('combobox', { name: 'Country' })).toHaveValue('Germany');
  });

  it('routes selected country and employment through a focused scan request', async () => {
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
      runScan: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
    });
    render(<SearchPage />);
    await screen.findByText('Remote Frontend Engineer');

    enterSearchQuery('frontend');
    fireEvent.change(screen.getByRole('combobox', { name: 'Country' }), { target: { value: 'Germany' } });
    openFilters();
    fireEvent.change(screen.getByRole('combobox', { name: 'Employment type' }), { target: { value: 'full_time' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    await waitFor(() => expect(bridge.runScan).toHaveBeenCalledWith({
      mode: 'query', query: 'frontend', country: 'Germany', employment: 'full_time',
    }));
  });

  it('only labels an engine-reported count as matching the focused scan', async () => {
    const legacyReport = makeWorldwideReport([makeWorldwideVacancy()]);
    installAllBridges({ getReport: vi.fn().mockResolvedValue(legacyReport) });

    render(<SearchPage />);
    await screen.findByText('Remote Frontend Engineer');
    expect(screen.queryByText(/matching the focused scan/i)).not.toBeInTheDocument();
  });

  it('does not show a focused count for a browse-all report even when legacy data contains one', async () => {
    const report = makeWorldwideReport([makeWorldwideVacancy()]);
    report.scanBounds = { mode: 'browse_all', resultCap: 5_000, resultCountBeforeCap: 1, complete: true, completenessReason: null };
    report.statistics.focusedMatches = 1;
    installAllBridges({ getReport: vi.fn().mockResolvedValue(report) });

    render(<SearchPage />);
    await screen.findByText('Remote Frontend Engineer');
    expect(screen.queryByText(/matching the focused scan/i)).not.toBeInTheDocument();
  });

  it('does not show the run log on the Search page (#562)', async () => {
    const report = makeWorldwideReport([makeWorldwideVacancy()]);
    report.statistics.rawRowsFetched = 12;
    report.statistics.focusedMatches = 3;
    installAllBridges({ getReport: vi.fn().mockResolvedValue(report) });

    render(<SearchPage />);
    await screen.findAllByText('Remote Frontend Engineer');
    expect(screen.queryByText('Scan details')).not.toBeInTheDocument();
    expect(screen.queryByText(/listings fetched/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Run /)).not.toBeInTheDocument();
  });

  it('does not re-fetch a large report when the window returns visible and no new report exists', async () => {
    const report = makeWorldwideReport([makeWorldwideVacancy()]);
    const getReport = vi.fn().mockResolvedValue(report);
    installAllBridges({
      getReport,
      getReportSummary: vi.fn().mockResolvedValue({ runId: report.runId, generatedAt: report.generatedAt, vacancyCount: 1 }),
      getScanStatus: vi.fn().mockResolvedValue({ scanning: false }),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));

    document.dispatchEvent(new Event('visibilitychange'));

    await waitFor(() => expect(getReport).toHaveBeenCalledTimes(1));
  });

  it('shows "Ranking for" with Edit over ranked results only, and never a second role input (#635)', async () => {
    const configured = {
      ...DEFAULT_CANDIDATE_PROFILE,
      targetRoles: ['Data analyst'],
      constraints: { ...DEFAULT_CANDIDATE_PROFILE.constraints, primaryCountry: 'Netherlands' },
    };
    // Ranked results: the line and its Edit button.
    installAllBridges({
      getSearchProfile: vi.fn().mockResolvedValue(configured),
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy({ profileScore: 80 })])),
    });
    const ranked = render(<SearchPage />);
    expect(await screen.findByText('Ranking for: Data analyst, Netherlands')).toBeInTheDocument();
    expect(screen.queryByLabelText('What role are you looking for?')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit what you are looking for' }));
    expect(await screen.findByRole('dialog', { name: 'What you are looking for' })).toBeInTheDocument();
    ranked.unmount();

    // Empty page with a role: the role buttons stay, no Ranking line.
    installAllBridges({ getSearchProfile: vi.fn().mockResolvedValue(configured) });
    const empty = render(<SearchPage />);
    expect(await screen.findByRole('button', { name: 'Search for Data analyst' })).toBeInTheDocument();
    expect(screen.queryByText(/Ranking for/)).not.toBeInTheDocument();
    empty.unmount();

    // Nothing set: one role flow only, the toolbar field.
    installAllBridges({ getSearchProfile: vi.fn().mockResolvedValue(DEFAULT_CANDIDATE_PROFILE) });
    render(<SearchPage />);
    await screen.findByRole('searchbox', { name: 'Role or keywords' });
    expect(screen.queryByLabelText('What role are you looking for?')).not.toBeInTheDocument();
    expect(screen.queryByText(/Ranking for/)).not.toBeInTheDocument();
  });

  it('keeps showing vacancies when the candidate profile has no targets configured', async () => {
    const onOpenSearchProfile = vi.fn();
    installAllBridges({
      getReport: vi
        .fn()
        .mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy({ profileScore: null })])),
    });

    render(<SearchPage onOpenSearchProfile={onOpenSearchProfile} />);

    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));
    expect(screen.getByText(/results are not ranked for you yet/i)).toBeInTheDocument();
    // The banner no longer describes the ordering at all, so it cannot claim one that never happened.
    expect(screen.queryByText(/results are ordered by/i)).not.toBeInTheDocument();
    // Opens the "What you are looking for" form in place (#635); it no longer navigates away.
    fireEvent.click(screen.getByRole('button', { name: 'Fill it in' }));
    expect(await screen.findByRole('dialog', { name: 'What you are looking for' })).toBeInTheDocument();
    expect(onOpenSearchProfile).not.toHaveBeenCalled();
  });

  it('credits the submitted query in the scoreless-results banner once a query was actually searched (issue #395)', async () => {
    const initialSession = createSearchSessionState();
    initialSession.appliedFilters = { ...initialSession.appliedFilters, query: 'frontend' };
    installAllBridges({
      getReport: vi
        .fn()
        .mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy({ profileScore: null })])),
    });

    render(<SearchSessionHarness initialSession={initialSession} />);

    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));
    expect(screen.getByText(/results are not ranked for you yet/i)).toBeInTheDocument();
    expect(screen.queryByText(/results are ordered by/i)).not.toBeInTheDocument();
  });

  it('ranks scoreless rows by query-match strength end to end once a query is submitted (issue #395)', async () => {
    const bridge = installAllBridges({
      runScan: vi.fn().mockResolvedValue(
        makeWorldwideReport([
          makeWorldwideVacancy({
            key: 'description-match',
            title: 'Business Analyst',
            company: 'Other Co',
            description: 'Works closely with the frontend team on requirements.',
            profileScore: null,
          }),
          makeWorldwideVacancy({
            key: 'title-match', title: 'Senior Frontend Engineer', company: 'Acme Corp', profileScore: null,
          }),
          makeWorldwideVacancy({
            key: 'exact-match', title: 'frontend', company: 'Other Co', profileScore: null,
          }),
        ]),
      ),
    });
    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

    fireEvent.change(screen.getByRole('searchbox', { name: 'Role or keywords' }), { target: { value: 'frontend' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    await waitFor(() => expect(bridge.runScan).toHaveBeenCalled());
    await waitFor(() => expect(screen.getAllByText(/frontend/i).length).toBeGreaterThan(0));

    const list = screen.getByLabelText('Vacancy results');
    const titles = Array.from(list.querySelectorAll('.truncate.text-sm.font-semibold')).map((el) => el.textContent);
    // Exact title match (tier 4) ranks first, a partial title match (tier 3) second, and a row
    // that only matches in its description (tier 1) last -- all three passed the query filter, but
    // the tier still orders them by how strongly each one actually matches.
    expect(titles).toEqual(['frontend', 'Senior Frontend Engineer', 'Business Analyst']);
  });

  it('explains when a saved profile exists but the loaded report is still unscored', async () => {
    const rescored = makeWorldwideReport([makeWorldwideVacancy({ profileScore: 82 })]);
    const bridge = installAllBridges({
      getReport: vi
        .fn()
        .mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy({ profileScore: null })])),
      getSearchProfile: vi.fn().mockResolvedValue({
        ...DEFAULT_CANDIDATE_PROFILE,
        targetRoles: ['Frontend Engineer'],
      }),
      runScan: vi.fn().mockResolvedValue(rescored),
    });

    render(<SearchPage />);

    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.getByText(/these results were found before what you are looking for was saved/i)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Fill it in' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Search again' }));

    await waitFor(() => expect(bridge.runScan).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText(/found before what you are looking for was saved/i)).not.toBeInTheDocument());
    expect(screen.getAllByText('Profile fit 82/100').length).toBeGreaterThan(0);
  });

  it('keeps unscored-report guidance when the current search profile cannot be loaded', async () => {
    installAllBridges({
      getReport: vi
        .fn()
        .mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy({ profileScore: null })])),
      getSearchProfile: vi.fn().mockRejectedValue(new Error('profile read failed')),
    });

    render(<SearchPage />);

    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));
    await waitFor(() =>
      expect(screen.getByText(/could not check what you are looking for/i)).toBeInTheDocument(),
    );
    expect(screen.queryByText(/profile read failed/i)).not.toBeInTheDocument();
  });

  describe('saved report context after restart (#538)', () => {
    const roleBox = () => screen.getByRole('searchbox', { name: 'Role or keywords' });

    it('restores the saved role and shows role and date without scanning', async () => {
      const report = makeFocusedReport([makeWorldwideVacancy({ location: 'Berlin, Germany' })], {
        role: 'Frontend Engineer',
        country: 'Germany',
      });
      const bridge = installAllBridges({ getReport: vi.fn().mockResolvedValue(report) });

      render(<SearchPage />);

      expect(
        await screen.findByText(
          `1 vacancy for Frontend Engineer in Germany · searched ${formatReportTimestamp(report.generatedAt)}`,
        ),
      ).toBeInTheDocument();
      expect(roleBox()).toHaveValue('Frontend Engineer');
      expect(screen.getByRole('combobox', { name: 'Country' })).toHaveValue('Germany');
      expect(bridge.runScan).not.toHaveBeenCalled();
    });

    it('keeps a newly typed role as the next scan and the summary on the saved report', async () => {
      const report = makeFocusedReport([makeWorldwideVacancy()], { role: 'Frontend Engineer' });
      installAllBridges({ getReport: vi.fn().mockResolvedValue(report) });

      render(<SearchPage />);
      await screen.findByText(/for Frontend Engineer · searched /);
      enterSearchQuery('Designer');

      expect(screen.getByText(/for Frontend Engineer · searched /)).toBeInTheDocument();
      expect(screen.getByText(/Showing results for 'Frontend Engineer'/)).toBeInTheDocument();
    });

    it('labels a browse-all report and restores no role', async () => {
      const report = makeFocusedReport([makeWorldwideVacancy()], {}, 'browse_all');
      installAllBridges({ getReport: vi.fn().mockResolvedValue(report) });

      render(<SearchPage />);

      expect(
        await screen.findByText(`1 vacancy · browse all · searched ${formatReportTimestamp(report.generatedAt)}`),
      ).toBeInTheDocument();
      expect(roleBox()).toHaveValue('');
    });

    it('labels a legacy report honestly without inventing a role or country', async () => {
      const report = makeWorldwideReport([makeWorldwideVacancy()]);
      installAllBridges({ getReport: vi.fn().mockResolvedValue(report) });

      render(<SearchPage />);

      expect(
        await screen.findByText(`1 vacancy · searched ${formatReportTimestamp(report.generatedAt)}`),
      ).toBeInTheDocument();
      expect(roleBox()).toHaveValue('');
      expect(screen.getByRole('combobox', { name: 'Country' })).toHaveValue('all');
    });

    it('does not overwrite a role typed while the report is still loading', async () => {
      let resolveReport: (report: GlobalRemoteReport) => void = () => {};
      installAllBridges({
        getReport: vi.fn().mockReturnValue(new Promise((resolve) => {
          resolveReport = resolve;
        })),
      });

      render(<SearchPage />);
      enterSearchQuery('Designer');
      resolveReport(makeFocusedReport([makeWorldwideVacancy()], { role: 'Frontend Engineer' }));

      await screen.findByText(/for Frontend Engineer · searched /);
      expect(roleBox()).toHaveValue('Designer');
    });

    it('lets the saved report country win over a delayed default location', async () => {
      let resolveSettings: (settings: typeof DEFAULT_SETTINGS) => void = () => {};
      installBridges();
      installWorkspaceBridge({
        getSettings: vi.fn().mockReturnValue(new Promise((resolve) => {
          resolveSettings = resolve;
        })),
      });
      installVacancyRadarBridge({
        getStatus: vi.fn().mockResolvedValue({ ready: true } satisfies VacancyEngineStatus),
        getReport: vi.fn().mockResolvedValue(
          makeFocusedReport([makeWorldwideVacancy()], { role: 'Frontend Engineer', country: 'France' }),
        ),
      });

      render(<SearchPage />);
      await screen.findByText(/for Frontend Engineer in France · searched /);
      resolveSettings({ ...DEFAULT_SETTINGS, defaultLocation: 'Germany' });

      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Country' })).toHaveValue('France'));
    });
  });

  it('seeds the country filter from the persisted default search location on first load', async () => {
    installBridges();
    installWorkspaceBridge({
      getSettings: vi.fn().mockResolvedValue({ ...DEFAULT_SETTINGS, defaultLocation: 'Germany' }),
    });
    installVacancyRadarBridge({
      getStatus: vi.fn().mockResolvedValue({ ready: true } satisfies VacancyEngineStatus),
      getReport: vi.fn().mockResolvedValue(
        makeWorldwideReport([
          makeWorldwideVacancy({ key: 'de-1', title: 'Backend Engineer', location: 'Munich, Germany', profileScore: 80 }),
          makeWorldwideVacancy({ key: 'us-1', title: 'Frontend Engineer', location: 'Austin, United States', profileScore: 80 }),
        ]),
      ),
    });

    render(<SearchPage />);

    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Country' })).toHaveValue('Germany'));
    await waitFor(() => expect(screen.getAllByText('Backend Engineer').length).toBeGreaterThan(0));
    expect(screen.queryByText('Frontend Engineer')).not.toBeInTheDocument();
  });

  it('merges delayed default-location hydration without clobbering edits already made', async () => {
    let resolveSettings: (settings: typeof DEFAULT_SETTINGS) => void = () => {};
    installBridges();
    installWorkspaceBridge({
      getSettings: vi.fn().mockReturnValue(new Promise((resolve) => {
        resolveSettings = resolve;
      })),
    });
    installVacancyRadarBridge({
      getStatus: vi.fn().mockResolvedValue({ ready: true } satisfies VacancyEngineStatus),
      getReport: vi.fn().mockResolvedValue(
        makeWorldwideReport([
          makeWorldwideVacancy({ title: 'Remote Engineer', location: 'Berlin, Germany' }),
        ]),
      ),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getAllByText('Remote Engineer').length).toBeGreaterThan(0));
    enterSearchQuery('Remote');
    resolveSettings({ ...DEFAULT_SETTINGS, defaultLocation: 'Germany' });

    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Country' })).toHaveValue('Germany'));
    expect(screen.getByRole('searchbox', { name: 'Role or keywords' })).toHaveValue('Remote');
    expect(screen.getAllByText('Remote Engineer').length).toBeGreaterThan(0);
  });

  it('still completes a scan after React StrictMode replays effect cleanup', async () => {
    installAllBridges({
      runScan: vi.fn().mockResolvedValue(
        makeWorldwideReport([makeWorldwideVacancy({ title: 'Strict Mode Role' })]),
      ),
    });

    render(
      <StrictMode>
        <SearchPage />
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());
    enterSearchQuery('Strict');
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    await waitFor(() => expect(screen.getAllByText('Strict Mode Role').length).toBeGreaterThan(0));
  });

  it('clicking Search refreshes external sources while a report is already loaded', async () => {
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
      runScan: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy({ title: 'Rescanned Role' })])),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));

    enterSearchQuery('Role');
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    await waitFor(() => expect(bridge.runScan).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getAllByText('Rescanned Role').length).toBeGreaterThan(0));
  });

  it('starts a fresh scan when Enter is pressed against an already-loaded report', async () => {
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
      runScan: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));

    enterSearchQuery('Remote');
    fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Role or keywords' }), {
      key: 'Enter',
      code: 'Enter',
    });
    await waitFor(() => expect(bridge.runScan).toHaveBeenCalledTimes(1));
  });

  it('does not start a scan when Enter is pressed with an empty keyword', async () => {
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));

    fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Role or keywords' }), {
      key: 'Enter',
      code: 'Enter',
    });
    expect(await screen.findByText(/add a role or keyword before starting a new worldwide scan/i)).toBeInTheDocument();
    expect(bridge.runScan).not.toHaveBeenCalled();
  });

  it('does not start a second scan when Enter is pressed again while one is running', async () => {
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
      runScan: vi.fn().mockReturnValue(new Promise<GlobalRemoteReport>(() => {})),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));

    enterSearchQuery('Remote');
    const box = screen.getByRole('searchbox', { name: 'Role or keywords' });
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(box).toBeDisabled());
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    expect(bridge.runScan).toHaveBeenCalledTimes(1);
  });

  it('keeps a visible label on the keyword field and says when the draft differs from the list', async () => {
    const next = makeWorldwideReport([makeWorldwideVacancy()]);
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(null),
      runScan: vi.fn().mockResolvedValue(next),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());
    enterSearchQuery('Frontend Engineer');
    expect(screen.getByText('Role or keywords')).toBeVisible();
    expect(screen.queryByText(/press enter or run new scan/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));
    expect(screen.getByText('Role or keywords')).toBeVisible();
    expect(screen.queryByText(/press enter or run new scan/i)).not.toBeInTheDocument();

    enterSearchQuery('Backend Developer');
    expect(
      screen.getByText("Press Enter to search for 'Backend Developer'. Showing results for 'Frontend Engineer'."),
    ).toBeInTheDocument();

    enterSearchQuery('Frontend Engineer');
    expect(screen.queryByText(/press enter or run new scan/i)).not.toBeInTheDocument();
  });

  it('keeps the applied report stable while editing a draft query', async () => {
    const bothVacancies = makeWorldwideReport([
      makeWorldwideVacancy(),
      makeWorldwideVacancy({ key: 'ww-2', provider: 'dice', title: 'Frontend Developer', company: 'Freeday' }),
    ]);
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(bothVacancies),
      runScan: vi.fn().mockResolvedValue(bothVacancies),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));
    expect(screen.getAllByText('Frontend Developer').length).toBeGreaterThan(0);

    fireEvent.change(screen.getByRole('searchbox', { name: 'Role or keywords' }), {
      target: { value: 'Remote' },
    });

    expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Frontend Developer').length).toBeGreaterThan(0);
    expect(bridge.runScan).not.toHaveBeenCalled();
  });

  it('applies secondary filters locally without starting a fresh scan', async () => {
    const bothVacancies = makeWorldwideReport([
      makeWorldwideVacancy(),
      makeWorldwideVacancy({ key: 'ww-2', provider: 'dice', title: 'Dice Frontend Role' }),
    ]);
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(bothVacancies),
      runScan: vi.fn().mockResolvedValue(bothVacancies),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));
    expect(screen.getAllByText('Dice Frontend Role').length).toBeGreaterThan(0);

    const resultsScroller = screen.getByLabelText('Vacancy results');
    Object.defineProperty(resultsScroller, 'scrollTop', { configurable: true, value: 84, writable: true });
    fireEvent.scroll(resultsScroller);

    openFilters();
    fireEvent.change(screen.getByRole('combobox', { name: 'Job source' }), {
      target: { value: 'dice' },
    });

    await waitFor(() => expect(screen.queryByText('Remote Frontend Engineer')).not.toBeInTheDocument());
    expect(screen.getAllByText('Dice Frontend Role').length).toBeGreaterThan(0);
    expect(screen.getByLabelText('Vacancy results').scrollTop).toBe(0);
    expect(bridge.runScan).not.toHaveBeenCalled();
  });

  it('forwards the typed role/keyword to the scan itself, not just the local filter', async () => {
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
      runScan: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));

    fireEvent.change(screen.getByRole('searchbox', { name: 'Role or keywords' }), {
      target: { value: 'backend engineer' },
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    await waitFor(() => expect(bridge.runScan).toHaveBeenCalledWith({ mode: 'query', query: 'backend engineer' }));
  });

  it('Clear filters applies immediately, with no separate Search click needed', async () => {
    const bothVacancies = makeWorldwideReport([
      makeWorldwideVacancy(),
      makeWorldwideVacancy({ key: 'ww-2', provider: 'dice', title: 'Frontend Developer', company: 'Freeday' }),
    ]);
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(bothVacancies),
      runScan: vi.fn().mockResolvedValue(bothVacancies),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));

    openFilters();
    fireEvent.change(screen.getByRole('combobox', { name: 'Job source' }), {
      target: { value: 'remotive' },
    });
    await waitFor(() => expect(screen.queryByText('Frontend Developer')).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));

    expect(screen.getAllByText('Frontend Developer').length).toBeGreaterThan(0);
    expect(screen.getByRole('searchbox', { name: 'Role or keywords' })).toHaveValue('');
  });

  it('paginates the results list instead of rendering every row at once', async () => {
    const manyVacancies = Array.from({ length: 20_000 }, (_, index) =>
      makeWorldwideVacancy({ key: `ww-${index}`, title: `Frontend Role ${index}` }),
    );
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport(manyVacancies)),
    });

    render(<SearchPage />);

    await waitFor(() => expect(screen.getByText(/^20000 vacancies/)).toBeInTheDocument(), { timeout: 5_000 });
    expect(screen.getByText('Page 1 of 800')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Frontend Role \d+/ })).toHaveLength(25);
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    await waitFor(() => expect(screen.getByText('Page 2 of 800')).toBeInTheDocument());
    expect(screen.getAllByRole('button', { name: /Frontend Role \d+/ })).toHaveLength(25);
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
  });

  it('opens on the page containing a preferred selected vacancy', async () => {
    const manyVacancies = Array.from({ length: 30 }, (_, index) =>
      makeWorldwideVacancy({
        key: `ww-${index}`,
        title: index === 29 ? 'Z Frontend Role 29' : `A Frontend Role ${String(index).padStart(2, '0')}`,
      }),
    );
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport(manyVacancies)),
    });

    render(<SearchPage preferredSelectedKey="ww-29" />);

    await waitFor(() => expect(screen.getByText('Page 2 of 2')).toBeInTheDocument());
    expect(screen.getAllByText('Z Frontend Role 29').length).toBeGreaterThan(0);
  });

  it('clamps a stale page and selects the first vacancy on the surviving page', async () => {
    const vacancies = Array.from({ length: 30 }, (_, index) =>
      makeWorldwideVacancy({
        key: `ww-${index}`,
        title: `Frontend Role ${String(index).padStart(2, '0')}`,
      }),
    );
    const getReport = vi.fn();
    installAllBridges({ getReport });
    const initialSession: SearchSessionState = {
      ...createSearchSessionState(),
      report: makeWorldwideReport(vacancies),
      reportHydrated: true,
      settingsHydrated: true,
      selectedKey: 'removed-vacancy',
      page: 99,
      listScrollTop: 88,
      detailScrollTop: 144,
    };

    render(<SearchSessionHarness initialSession={initialSession} />);

    await waitFor(() => expect(screen.getByText('Page 2 of 2')).toBeInTheDocument());
    expect(screen.getByRole('heading', { level: 2, name: 'Frontend Role 25' })).toBeInTheDocument();
    expect(screen.getByLabelText('Vacancy results').scrollTop).toBe(0);
    expect(screen.getByLabelText('Vacancy details').scrollTop).toBe(0);
    expect(getReport).not.toHaveBeenCalled();
  });

  it('surfaces partial worldwide source health and snapshot age', async () => {
    const warning =
      'stale parsed snapshot reused from 2026-08-30T10:00:00.000Z after rate_limited_status';
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(
        makeWorldwideReport([makeWorldwideVacancy()], [
          {
            id: 'workable_global:all-customers',
            provider: 'workable_global',
            url: 'https://www.workable.com/boards/workable.xml',
            requests: 1,
            listings: 1,
            status: 'partial',
            error: warning,
            networkAttempts: 1,
            retries: 0,
            complete: false,
            completenessReason: warning,
            continuationCursor: null,
          },
        ]),
      ),
    });

    render(<SearchPage />);

    await waitFor(() => expect(screen.getByText(/some sources could not be checked/i)).toBeInTheDocument());
    // Collapsed by default; the summary only appears once the toggle is opened. The raw reason with
    // the provider id is not shown at all, only copied through "Copy diagnostics" (#562).
    expect(screen.queryByText(/returned partial or no results/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /some sources could not be checked/i }));
    expect(screen.getByText('1 source returned partial or no results.')).toBeInTheDocument();
    expect(screen.getByText('1 source stopped early.')).toBeInTheDocument();
    expect(screen.getByText('Workable')).toBeInTheDocument();
    expect(screen.queryByText(/Results from the other/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/workable_global:all-customers/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Run ww-run-1/)).not.toBeInTheDocument();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy diagnostics' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]![0]).toContain(`Workable (workable_global:all-customers, partial): ${warning}`);
    expect(writeText.mock.calls[0]![0]).toContain('Run ww-run-1');
  });

  it('copies the AI search intent provenance with the diagnostics, without profile text (#684)', async () => {
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(
        makeWorldwideReport([makeWorldwideVacancy()], [
          {
            id: 'ai_web_search',
            provider: 'ai_web_search',
            url: 'https://github.com/jortega0033/open-vacancy-radar/issues/398',
            requests: 1,
            listings: 0,
            status: 'partial',
            error: 'Dropped 1 candidate(s) failed schema validation.',
            networkAttempts: 2,
            retries: 0,
            complete: true,
            completenessReason: null,
            continuationCursor: null,
            aiSearchIntent: {
              intentVersion: 1,
              scanId: 'scan-684',
              mode: 'query',
              criteria: {
                role: { requested: true, value: 'UI engineer', pushdown: 'prompt_guidance', enforcedLocally: true },
                country: { requested: true, value: 'Germany', pushdown: 'prompt_guidance', enforcedLocally: true },
                employment: { requested: false, value: null, pushdown: 'not_requested', enforcedLocally: false },
                salary: { requested: true, value: 'EUR 65,000; unknown salaries kept', pushdown: 'unsupported', enforcedLocally: true },
              },
              candidateContext: { skillCount: 2, experienceYearsIncluded: true, homeCountryIncluded: false, savedTargetRolesSearched: false },
            },
          },
        ]),
      ),
    });

    render(<SearchPage />);

    await waitFor(() => expect(screen.getByText(/some sources could not be checked/i)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /some sources could not be checked/i }));
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy diagnostics' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = writeText.mock.calls[0]![0] as string;
    expect(copied).toContain(
      'AI search intent v1, run scan-684: role "UI engineer" (sent to AI as guidance), country "Germany" (sent to AI as guidance), salary "EUR 65,000; unknown salaries kept" (not searchable, applied locally); 2 saved skill(s) as background, saved target roles not searched',
    );
  });

  describe('copied AI search intent line is robust to what a saved report holds (#684)', () => {
    const aiSource = (aiSearchIntent?: unknown) => ({
      id: 'ai_web_search',
      provider: 'ai_web_search',
      url: 'https://github.com/jortega0033/open-vacancy-radar/issues/398',
      requests: 1,
      listings: 0,
      status: 'partial',
      error: 'Dropped 1 candidate(s) failed schema validation.',
      networkAttempts: 2,
      retries: 0,
      complete: true,
      completenessReason: null,
      continuationCursor: null,
      ...(aiSearchIntent === undefined ? {} : { aiSearchIntent }),
    });

    const intentV1 = (role: string) => ({
      intentVersion: 1,
      scanId: 'scan-684',
      mode: 'query',
      criteria: {
        role: { requested: true, value: role, pushdown: 'prompt_guidance', enforcedLocally: true },
        country: { requested: false, value: null, pushdown: 'not_requested', enforcedLocally: false },
        employment: { requested: false, value: null, pushdown: 'not_requested', enforcedLocally: false },
        salary: { requested: false, value: null, pushdown: 'not_requested', enforcedLocally: false },
      },
      candidateContext: { skillCount: 1, experienceYearsIncluded: false, homeCountryIncluded: false, savedTargetRolesSearched: false },
    });

    async function copiedDiagnosticsFor(source: unknown): Promise<string> {
      installAllBridges({
        getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()], [source as never])),
      });
      render(<SearchPage />);
      await waitFor(() => expect(screen.getByText(/some sources could not be checked/i)).toBeInTheDocument());
      fireEvent.click(screen.getByRole('button', { name: /some sources could not be checked/i }));
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
      fireEvent.click(screen.getByRole('button', { name: 'Copy diagnostics' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      return writeText.mock.calls[0]![0] as string;
    }

    it('redacts what the person typed into the role, like the source warnings next to it', async () => {
      const copied = await copiedDiagnosticsFor(aiSource(intentV1('engineer jane.doe@example.com at C:/Users/Jane/cv.pdf')));
      expect(copied).toContain('AI search intent v1, run scan-684: role "engineer [redacted-email] at [redacted-path]" (sent to AI as guidance)');
      expect(copied).not.toContain('jane.doe@example.com');
      expect(copied).not.toContain('Jane');
    });

    it('copies the other diagnostics and says the line is not shown when the saved version is unknown', async () => {
      const copied = await copiedDiagnosticsFor(aiSource({ ...intentV1('UI engineer'), intentVersion: 3, criteria: 'something new' }));
      expect(copied).toContain('AI search intent v3 not shown (this version of the app reads v1-v2)');
      expect(copied).not.toContain('UI engineer');
      expect(copied).toContain('Run ww-run-1');
      expect(copied).toContain('failed schema validation');
    });

    it('copies the other diagnostics when the saved record is malformed', async () => {
      for (const malformed of ['text', 42, [], { intentVersion: 1 }, { ...intentV1('x'), criteria: { role: 'x' } }]) {
        const copied = await copiedDiagnosticsFor(aiSource(malformed));
        expect(copied).toMatch(/AI search intent( v1)? not shown \((unrecognised format|incomplete record)\)/u);
        expect(copied).toContain('Run ww-run-1');
        expect(copied).toContain('failed schema validation');
        cleanup();
      }
    });

    it('an older report without the record copies exactly as before, with no intent line', async () => {
      const copied = await copiedDiagnosticsFor(aiSource());
      expect(copied).not.toContain('AI search intent');
      expect(copied).toContain('failed schema validation');
    });
  });

  describe('AI web search failure notice (#559)', () => {
    const aiSource = (error: string, completenessReason: string, status: 'error' | 'blocked' = 'error') => ({
      id: 'ai_web_search',
      provider: 'ai_web_search' as const,
      url: 'https://github.com/jortega0033/open-vacancy-radar/issues/398',
      requests: 0,
      listings: 0,
      status,
      error,
      networkAttempts: 0,
      retries: 0,
      complete: false,
      completenessReason,
      continuationCursor: null,
    });

    afterEach(() => resetProviderLimitsForTest());

    it('says outright that AI web search could not start, and copies the real reason', async () => {
      installAllBridges({
        getReport: vi.fn().mockResolvedValue(
          makeWorldwideReport([makeWorldwideVacancy()], [
            aiSource('Could not start the AI web discovery session: not found (daemon answered 404)', 'Incomplete: the session failed to start.'),
          ]),
        ),
      });
      render(<SearchPage />);

      const notice = await screen.findByTestId('ai-web-search-notice');
      expect(notice).toHaveTextContent('AI web search could not start, so these results are from job sites only.');
      // Visible without opening the collapsed source list.
      expect(screen.queryByText(/returned partial or no results/i)).not.toBeInTheDocument();
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
      fireEvent.click(within(notice).getByRole('button', { name: 'Copy diagnostics' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      expect(writeText.mock.calls[0]![0]).toContain(
        'AI Web Search (ai_web_search, error): Incomplete: the session failed to start. Could not start the AI web discovery session: not found (daemon answered 404)',
      );
    });

    const limitReport = (error: string, generatedAt: string) => ({
      ...makeWorldwideReport([makeWorldwideVacancy()], [aiSource(error, 'Incomplete: the session failed.')]),
      generatedAt,
    });

    it('names Claude and its reset time for a fresh report, and records the limit', async () => {
      installAllBridges({
        getReport: vi.fn().mockResolvedValue(limitReport("You've hit your session limit · resets 11:59pm", new Date().toISOString())),
      });
      render(<SearchPage />);

      expect(await screen.findByTestId('ai-web-search-notice')).toHaveTextContent(
        'AI web search did not run: Claude has reached its usage limit until 11:59pm.',
      );
      await waitFor(() => expect(activeProviderLimit('claude')).toMatchObject({ resetLabel: '11:59pm' }));
    });

    it('records nothing for an old saved report whose reset has passed, and does not call the limit current', async () => {
      installAllBridges({
        getReport: vi.fn().mockResolvedValue(limitReport("You've hit your session limit · resets 10:10pm", '2026-08-29T11:00:00.000Z')),
      });
      render(<SearchPage />);

      const notice = await screen.findByTestId('ai-web-search-notice');
      expect(notice).toHaveTextContent('AI web search did not run in this scan: Claude was at its usage limit.');
      expect(notice).not.toHaveTextContent(/until/);
      expect(activeProviderLimit('claude')).toBeUndefined();
    });

    it('records nothing for a report older than five hours with no reset time', async () => {
      installAllBridges({
        getReport: vi.fn().mockResolvedValue(
          limitReport("You've hit your session limit", new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString()),
        ),
      });
      render(<SearchPage />);

      await screen.findByTestId('ai-web-search-notice');
      expect(activeProviderLimit('claude')).toBeUndefined();
    });

    it('never overwrites a newer Claude limit', async () => {
      const newer = { provider: 'claude' as const, reachedAt: Date.now(), resetLabel: 'newer', resetAt: Date.now() + 60 * 60 * 1000 };
      recordProviderLimit(newer);
      installAllBridges({
        getReport: vi.fn().mockResolvedValue(
          limitReport("You've hit your session limit · resets 11:59pm", new Date(Date.now() - 60_000).toISOString()),
        ),
      });
      render(<SearchPage />);

      await screen.findByTestId('ai-web-search-notice');
      expect(activeProviderLimit('claude')).toEqual(newer);
    });

    it('names a missing sign-in', async () => {
      installAllBridges({
        getReport: vi.fn().mockResolvedValue(
          makeWorldwideReport([makeWorldwideVacancy()], [
            aiSource('Claude Code is not signed in, so AI web discovery was skipped for this scan.', 'Skipped: Claude Code is not signed in.', 'blocked'),
          ]),
        ),
      });
      render(<SearchPage />);

      expect(await screen.findByTestId('ai-web-search-notice')).toHaveTextContent('AI web search did not run: Claude Code is not signed in.');
    });

    it('stays away when the scan did not include AI web search', async () => {
      installAllBridges({ getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])) });
      render(<SearchPage />);
      await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));
      expect(screen.queryByTestId('ai-web-search-notice')).not.toBeInTheDocument();
    });
  });

  it('groups failed, stopped and not-set-up sources and only claims the rest are complete when they are', async () => {
    const onOpenSearchProfile = vi.fn();
    const okSource = (provider: 'remotive' | 'jobicy' | 'dice') => ({
      id: `${provider}:all`,
      provider,
      url: `https://example.test/${provider}`,
      requests: 1,
      listings: 2,
      status: 'success' as const,
      error: null,
      networkAttempts: 1,
      retries: 0,
      complete: true,
      completenessReason: null,
      continuationCursor: null,
    });
    const report = makeWorldwideReport([makeWorldwideVacancy()], [
      okSource('remotive'),
      okSource('jobicy'),
      { ...okSource('dice'), status: 'error' as const, error: 'HTTP 500', complete: false, completenessReason: 'HTTP 500' },
      {
        ...okSource('jobicy'),
        id: 'ats_roster_lever:roster-scan',
        provider: 'ats_roster_lever' as const,
        requests: 0,
        listings: 0,
        error: 'No imported roster entries for this provider yet; run the ats-roster:import CLI command first.',
      },
    ]);
    installAllBridges({ getReport: vi.fn().mockResolvedValue(report) });

    render(<SearchPage onOpenSearchProfile={onOpenSearchProfile} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Some sources could not be checked (2)' }));

    expect(
      screen.getByText('2 sources returned partial or no results. Results from the other sources are complete.'),
    ).toBeInTheDocument();
    expect(screen.getByText('1 source failed.')).toBeInTheDocument();
    expect(screen.getByText('1 source not set up.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Download company list' }));
    expect(onOpenSearchProfile).toHaveBeenCalledTimes(1);
  });

  it('shows the match count with the report role and scan date, and no run log', async () => {
    const report = makeFocusedReport([makeWorldwideVacancy()], { role: 'Frontend Engineer' });
    report.statistics.rawRowsFetched = 12;
    report.statistics.focusedMatches = 3;
    const bridge = installAllBridges({
      getReport: vi.fn().mockResolvedValue(null),
      runScan: vi.fn().mockResolvedValue(report),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());
    enterSearchQuery('Frontend Engineer');
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    expect(
      await screen.findByText(`1 vacancy for Frontend Engineer · searched ${formatReportTimestamp(report.generatedAt)}`),
    ).toBeInTheDocument();
    expect(bridge.runScan).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/listings fetched/i)).not.toBeInTheDocument();
  });

  it('reports the missing verification as absent for a vacancy with no sponsor match', async () => {
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
    });

    render(<SearchPage />);

    await waitFor(() => expect(screen.getByText('Employer verification: none for this vacancy')).toBeInTheDocument());
    // One line above the fold; the explanation sits behind the info toggle and appears once.
    expect(screen.queryByText(/no check ran, so this says nothing against the employer/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'About employer verification' }));
    expect(screen.getAllByText(/no check ran, so this says nothing against the employer/i)).toHaveLength(1);
    expect(screen.queryByText(/employer verification is not available/i)).not.toBeInTheDocument();

    expect(screen.queryByText(/recognised sponsor/i)).not.toBeInTheDocument();
  });

  it('shows a best-effort possible sponsor match for a matched vacancy', async () => {
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(
        makeWorldwideReport([
          makeWorldwideVacancy({
            location: 'Amsterdam, Netherlands',
            worldwideSponsorMatch: { legalName: 'Acme Technologies B.V.', kvkNumber: '01234567' },
          }),
        ]),
      ),
    });

    render(<SearchPage />);

    await waitFor(() => expect(screen.getAllByText(/possible sponsor match/i).length).toBeGreaterThan(0));
    expect(screen.getAllByText(/Acme Technologies B\.V\./).length).toBeGreaterThan(0);
  });

  it('runs the scan from the empty state and shows a real loading state', async () => {
    let resolveScan: (report: GlobalRemoteReport) => void = () => {};
    const scanPromise = new Promise<GlobalRemoteReport>((resolve) => {
      resolveScan = resolve;
    });
    const bridge = installAllBridges({ runScan: vi.fn().mockReturnValue(scanPromise) });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

    enterSearchQuery('Frontend');
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /run the first scan/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/no search yet/i)).not.toBeInTheDocument();

    resolveScan(makeWorldwideReport([makeWorldwideVacancy({ title: 'Frontend Developer' })]));

    await waitFor(() => expect(screen.getAllByText('Frontend Developer').length).toBeGreaterThan(0));
    expect(screen.queryByText(/searching job sites/i)).not.toBeInTheDocument();
    expect(bridge.runScan).toHaveBeenCalledTimes(1);
  });

  describe('progressive search results (issue #252)', () => {
    it.each([
      { picked: false, count: 30, removed: false, expected: 29 },
      { picked: true, count: 30, removed: false, expected: 1 },
      { picked: true, count: 14, removed: false, expected: 1 },
      { picked: true, count: 30, removed: true, expected: 29 },
    ])('selects row $expected after ranking (picked: $picked, count: $count, removed: $removed)', async ({ picked, count, removed, expected }) => {
      const originalScroll = HTMLElement.prototype.scrollIntoView;
      const scroll = vi.fn();
      HTMLElement.prototype.scrollIntoView = scroll;
      onTestFinished(() => { HTMLElement.prototype.scrollIntoView = originalScroll; });
      let finish!: (report: GlobalRemoteReport) => void;
      const scan = new Promise<GlobalRemoteReport>((resolve) => { finish = resolve; });
      const { emit } = installProgressCapturingBridge({ runScan: vi.fn().mockReturnValue(scan) });
      const vacancies = Array.from({ length: count }, (_, index) => makeWorldwideVacancy({
        key: `role-${index}`,
        title: `Frontend Role ${index}`,
        url: `https://example.invalid/jobs/${index}`,
        profileScore: null,
      }));

      render(<SearchPage />);
      await screen.findByText(/no search yet/i);
      enterSearchQuery('Frontend');
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      emit({ sourceId: 'himalayas', vacancies: vacancies.slice(0, 2) });
      await screen.findByRole('heading', { level: 2, name: 'Frontend Role 0' });
      if (picked) fireEvent.click(screen.getByRole('button', { name: /^Frontend Role 1 / }));

      const ranked = vacancies.filter((row) => !removed || row.key !== 'role-1');
      finish(makeWorldwideReport(ranked.map((row, index) => ({ ...row, profileScore: 60 + index }))));
      const title = `Frontend Role ${expected}`;
      await waitFor(() => {
        const selected = screen.getByLabelText('Vacancy results').querySelector('[aria-current="true"]');
        expect(selected).toHaveTextContent(title);
        expect(screen.getByRole('heading', { level: 2, name: title })).toBeInTheDocument();
        if (picked && !removed) expect(scroll.mock.contexts).toContain(selected);
      });
    });

    it('shows an honest zero-match list on a first scan before any source answers, then each row as it arrives', async () => {
      const { emit } = installProgressCapturingBridge({ runScan: vi.fn().mockReturnValue(new Promise(() => {})) });

      render(<SearchPage />);
      await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());
      enterSearchQuery('Frontend');
      fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

      // The live list itself, at zero, not a skeleton that hides whether anything matched yet.
      expect(await screen.findByText(/^0 vacancies so far$/i)).toBeInTheDocument();
      expect(screen.getByLabelText('Vacancy results')).toHaveTextContent(/searching job sites/i);
      expect(screen.getByText(/0 new matches so far/i)).toBeInTheDocument();
      // No saved report means no toggle back to one.
      expect(screen.queryByRole('button', { name: 'Show previous results' })).not.toBeInTheDocument();

      emit({
        sourceId: 'himalayas',
        vacancies: [makeWorldwideVacancy({ key: 'first-live', title: 'First Live Frontend Role', profileScore: null })],
      });
      await waitFor(() => expect(screen.getByText(/^1 vacancy so far$/i)).toBeInTheDocument());
      expect(screen.getByText(/1 new match so far/i)).toBeInTheDocument();
      expect(screen.getAllByText('First Live Frontend Role').length).toBeGreaterThan(0);
    });

    it('shows a vacancy pushed via vacancy:scan-progress before the scan promise resolves, and the final report replaces it exactly', async () => {
      let resolveScan: (report: GlobalRemoteReport) => void = () => {};
      const scanPromise = new Promise<GlobalRemoteReport>((resolve) => {
        resolveScan = resolve;
      });
      const { emit } = installProgressCapturingBridge({ runScan: vi.fn().mockReturnValue(scanPromise) });

      render(<SearchPage />);
      await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

      enterSearchQuery('Frontend');
      fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
      await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());

      // Provably before `runScan`'s own promise resolves: nothing has resolved it yet.
      emit({
        sourceId: 'himalayas',
        vacancies: [makeWorldwideVacancy({ key: 'streamed-1', title: 'Streamed Frontend Role', profileScore: null })],
      });

      await waitFor(() => expect(screen.getAllByText('Streamed Frontend Role').length).toBeGreaterThan(0));
      // Honest "not yet scored" state, not a real-looking match percentage.
      expect(screen.getByText(/jobs appear here as they are found/i)).toBeInTheDocument();

      resolveScan(makeWorldwideReport([makeWorldwideVacancy({ title: 'Frontend Developer' })]));

      await waitFor(() => expect(screen.getAllByText('Frontend Developer').length).toBeGreaterThan(0));
      // The final, non-streaming list is exactly what loaded -- no partial-only row survives.
      expect(screen.queryByText('Streamed Frontend Role')).not.toBeInTheDocument();
      expect(screen.queryByText(/jobs appear here as they are found/i)).not.toBeInTheDocument();
    });

    it('filters live rows by the just-submitted role and country instead of showing every raw streamed hit (issue #394)', async () => {
      let resolveScan: (report: GlobalRemoteReport) => void = () => {};
      const scanPromise = new Promise<GlobalRemoteReport>((resolve) => {
        resolveScan = resolve;
      });
      const { emit } = installProgressCapturingBridge({ runScan: vi.fn().mockReturnValue(scanPromise) });

      render(<SearchPage />);
      await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

      enterSearchQuery('frontend engineer');
      fireEvent.change(screen.getByRole('combobox', { name: 'Country' }), { target: { value: 'Netherlands' } });
      fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
      await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());

      // A mixed batch, streamed before `runScan`'s own promise resolves: one matches the
      // just-submitted role+country, the rest match neither (a different role, or the right role
      // in the wrong country) -- exactly the shape of the raw, cross-source discovery feed.
      emit({
        sourceId: 'himalayas',
        vacancies: [
          makeWorldwideVacancy({
            key: 'match-1',
            title: 'Frontend Engineer',
            location: 'Netherlands',
            profileScore: null,
          }),
          makeWorldwideVacancy({
            key: 'wrong-role-1',
            title: 'Business Analyst',
            location: 'Netherlands',
            profileScore: null,
          }),
          makeWorldwideVacancy({
            key: 'wrong-country-1',
            title: 'Frontend Engineer',
            location: 'United Kingdom',
            profileScore: null,
          }),
        ],
      });

      await waitFor(() => expect(screen.getAllByText('Frontend Engineer').length).toBeGreaterThan(0));
      // Only the row matching the just-submitted role AND country is shown live -- not the raw,
      // unfiltered streamed batch, and not a stale/empty filter left over from before this scan.
      expect(screen.queryByText('Business Analyst')).not.toBeInTheDocument();
      // The running count reflects the filtered set (1), never the raw streamed batch size (3).
      expect(screen.getByText(/^1 vacancy so far$/i)).toBeInTheDocument();

      resolveScan(makeWorldwideReport([makeWorldwideVacancy({ title: 'Frontend Engineer', location: 'Netherlands' })]));
      await waitFor(() => expect(screen.queryByText(/searching job sites/i)).not.toBeInTheDocument());
    });

    it('keeps the salary note/count in sync with the live-filtered list instead of the stale applied filters (issue #394)', async () => {
      const scanPromise = new Promise<GlobalRemoteReport>(() => {}); // never resolves in this test
      const { emit } = installProgressCapturingBridge({ runScan: vi.fn().mockReturnValue(scanPromise) });

      render(<SearchPage />);
      await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

      enterSearchQuery('frontend engineer');
      openFilters();
      fireEvent.change(screen.getByLabelText('Minimum annual salary'), { target: { value: '100000' } });
      fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
      await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());

      emit({
        sourceId: 'himalayas',
        vacancies: [makeWorldwideVacancy({ key: 'salary-1', title: 'Frontend Engineer', profileScore: null })],
      });
      await waitFor(() => expect(screen.getAllByText('Frontend Engineer').length).toBeGreaterThan(0));

      // The just-submitted salary minimum is already in effect for the live list (not the generic
      // no-filter note), matching what `visible` is actually filtering by while streaming.
      expect(screen.queryByText('Salary shown only where advertised')).not.toBeInTheDocument();
      expect(screen.getByText(/comparable.*unknown/i)).toBeInTheDocument();
    });

    it('clears stale streamed rows on a genuine scan failure instead of leaving them filtered by the wrong criteria (issue #394)', async () => {
      let rejectScan: (error: Error) => void = () => {};
      const scanPromise = new Promise<GlobalRemoteReport>((_resolve, reject) => {
        rejectScan = reject;
      });
      const { emit } = installProgressCapturingBridge({ runScan: vi.fn().mockReturnValue(scanPromise) });

      render(<SearchPage />);
      await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

      enterSearchQuery('frontend');
      fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
      await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());

      emit({
        sourceId: 'himalayas',
        vacancies: [makeWorldwideVacancy({ key: 'doomed-1', title: 'Frontend Doomed Role', profileScore: null })],
      });
      await waitFor(() => expect(screen.getAllByText('Frontend Doomed Role').length).toBeGreaterThan(0));

      rejectScan(new Error('scan failed: source timed out'));

      // The failed attempt's own streamed rows do not linger on screen filtered by whatever the
      // (empty, on a first scan) applied filters happen to be -- they are cleared along with its
      // now-abandoned pending criteria.
      await waitFor(() => expect(screen.queryByText('Frontend Doomed Role')).not.toBeInTheDocument());
      expect(screen.getByText(/search failed/i)).toBeInTheDocument();
    });

    it('subscribes exactly once per mount and unsubscribes on unmount, so navigating away and back never duplicates the listener', async () => {
      const { bridge, listenerCount, unsubscribeFns } = installProgressCapturingBridge();

      const { unmount } = render(<SearchPage />);
      await waitFor(() => expect(bridge.onScanProgress).toHaveBeenCalledTimes(1));
      expect(listenerCount()).toBe(1);

      unmount();
      expect(unsubscribeFns[0]).toHaveBeenCalledTimes(1);
      expect(listenerCount()).toBe(0);

      // Navigate back: a second mount subscribes its own listener, never stacking onto the first.
      render(<SearchPage />);
      await waitFor(() => expect(bridge.onScanProgress).toHaveBeenCalledTimes(2));
      expect(listenerCount()).toBe(1);
    });

    it('reattaching to a scan already in flight also picks up its next progress event, not just its eventual completion', async () => {
      const getScanStatus = vi.fn().mockResolvedValue({ scanning: true });
      const { emit } = installProgressCapturingBridge({ getReport: vi.fn().mockResolvedValue(null), getScanStatus });

      render(<SearchPage />);
      await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());

      emit({
        sourceId: 'jobicy',
        vacancies: [makeWorldwideVacancy({ key: 'reattached-1', title: 'Reattached Streamed Role' })],
      });

      await waitFor(() => expect(screen.getAllByText('Reattached Streamed Role').length).toBeGreaterThan(0));
    });

    it('shows the rescan\'s live rows even though an old report is already loaded, with an explicit way back to it (issue #364)', async () => {
      const scanPromise = new Promise<GlobalRemoteReport>(() => {}); // never resolves in this test
      const { emit } = installProgressCapturingBridge({
        getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy({ title: 'Existing Role' })])),
        runScan: vi.fn().mockReturnValue(scanPromise),
      });

      render(<SearchPage />);
      await waitFor(() => expect(screen.getAllByText('Existing Role').length).toBeGreaterThan(0));

      enterSearchQuery('Role');
      fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
      await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());

      // The current search owns the view immediately, before any source has emitted a row. Keeping
      // the old report here made the scan look non-progressive and left the old query label visible.
      expect(screen.queryByText('Existing Role')).not.toBeInTheDocument();
      expect(screen.getByText(/^0 vacancies so far$/i)).toBeInTheDocument();
      expect(screen.getByText(/0 new matches so far/i)).toBeInTheDocument();
      expect(screen.queryByText(/Press Enter to search/i)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Show previous results' })).toBeInTheDocument();

      // Provably before `runScan`'s own promise resolves: nothing has resolved it yet.
      emit({
        sourceId: 'himalayas',
        vacancies: [makeWorldwideVacancy({ key: 'mid-rescan-1', title: 'Mid Rescan Streamed Role' })],
      });

      // The rescan's own live row is what's visible, not the stale saved report -- silently sitting
      // on old data while a scan the user asked for runs is exactly the bug #364 reported.
      await waitFor(() => expect(screen.getAllByText('Mid Rescan Streamed Role').length).toBeGreaterThan(0));
      expect(screen.queryByText('Existing Role')).not.toBeInTheDocument();
      // Marked as not final, and never a real-looking score.
      expect(screen.getByText(/live · not yet scored/i)).toBeInTheDocument();
      expect(screen.getByText(/1 new match so far/i)).toBeInTheDocument();

      // An explicit, discoverable way back to the saved report while the rescan keeps running.
      fireEvent.click(screen.getByRole('button', { name: 'Show previous results' }));
      await waitFor(() => expect(screen.getAllByText('Existing Role').length).toBeGreaterThan(0));
      expect(screen.queryByText('Mid Rescan Streamed Role')).not.toBeInTheDocument();

      // And back to live from there.
      fireEvent.click(screen.getByRole('button', { name: /show current search/i }));
      await waitFor(() => expect(screen.getAllByText('Mid Rescan Streamed Role').length).toBeGreaterThan(0));
    });

    it('never lets a provisional live row (with an old report loaded) get an application prepared (issue #363)', async () => {
      const scanPromise = new Promise<GlobalRemoteReport>(() => {}); // never resolves in this test
      const { emit } = installProgressCapturingBridge({
        getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy({ title: 'Existing Role' })])),
        runScan: vi.fn().mockReturnValue(scanPromise),
      });

      render(<SearchPage />);
      await waitFor(() => expect(screen.getAllByText('Existing Role').length).toBeGreaterThan(0));

      enterSearchQuery('Role');
      fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
      await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());

      emit({
        sourceId: 'himalayas',
        vacancies: [makeWorldwideVacancy({ key: 'mid-rescan-2', title: 'Mid Rescan Streamed Role' })],
      });
      await waitFor(() => expect(screen.getAllByText('Mid Rescan Streamed Role').length).toBeGreaterThan(0));

      const prepareButton = screen.getByRole('button', { name: /get ready to apply|finishing scan/i });
      expect(prepareButton).toBeDisabled();
    });

    it('shows job-site rows while the AI web search is still running, says what the run waits for, and keeps them unpreparable (#685)', async () => {
      const scanPromise = new Promise<GlobalRemoteReport>(() => {}); // the AI step never finishes in this test
      const { emit } = installProgressCapturingBridge({
        getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy({ title: 'Existing Role' })])),
        runScan: vi.fn().mockReturnValue(scanPromise),
        getScanProgress: vi.fn().mockResolvedValue({
          scanning: true,
          scanId: 'scan-685',
          startedAt: Date.now(),
          sourcesDone: 13,
          sourcesTotal: 13,
          vacanciesSoFar: 1,
          aiWebSearch: 'running',
        }),
      });

      render(<SearchPage />);
      await waitFor(() => expect(screen.getAllByText('Existing Role').length).toBeGreaterThan(0));

      enterSearchQuery('Role');
      fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
      await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());

      emit({
        scanId: 'scan-685',
        sourceId: 'himalayas',
        vacancies: [makeWorldwideVacancy({ key: 'while-ai-1', title: 'Role Streamed While AI Runs' })],
      } as ScanProgressEvent);
      await waitFor(() => expect(screen.getAllByText('Role Streamed While AI Runs').length).toBeGreaterThan(0));
      expect(screen.getByText(/live · not yet scored/i)).toBeInTheDocument();
      expect(await screen.findByText('All 13 source groups checked. Waiting for the AI web search to finish…')).toBeInTheDocument();
      expect(screen.getByTestId('ai-web-search-step')).toHaveTextContent('AI web search: running');
      expect(screen.getByRole('button', { name: /get ready to apply|finishing scan/i })).toBeDisabled();
    });
  });

  describe('live rows, ordering and duplicate keys (issue #464)', () => {
    it('never shows a late progress event as a live row when no scan is running', async () => {
      const { emit } = installProgressCapturingBridge({ getReport: vi.fn().mockResolvedValue(null) });

      render(<SearchPage />);
      await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

      // A straggler from a scan that already ended: nothing is scanning, so nothing is "live".
      emit({
        sourceId: 'himalayas',
        vacancies: [makeWorldwideVacancy({ key: 'late-1', title: 'Late Streamed Role', profileScore: null })],
      });

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.queryByText('Late Streamed Role')).not.toBeInTheDocument();
      expect(screen.queryByText(/live · not yet scored/i)).not.toBeInTheDocument();
    });

    it('shows the live badge only while the scan runs, and drops it with the final report', async () => {
      let resolveScan!: (report: GlobalRemoteReport) => void;
      const scanPromise = new Promise<GlobalRemoteReport>((resolve) => {
        resolveScan = resolve;
      });
      const { emit } = installProgressCapturingBridge({
        getReport: vi.fn().mockResolvedValue(null),
        runScan: vi.fn().mockReturnValue(scanPromise),
      });

      render(<SearchPage />);
      await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());
      enterSearchQuery('frontend');
      fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
      await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());

      const streamed = makeWorldwideVacancy({ key: 'bjak-1', title: 'Frontend Engineer', company: 'Bjak', profileScore: null });
      emit({ sourceId: 'himalayas', vacancies: [streamed, { ...streamed }] });
      await waitFor(() => expect(screen.getAllByText(/live · not yet scored/i)).toHaveLength(1));

      resolveScan(makeWorldwideReport([{ ...streamed, profileScore: 98 }]));

      await waitFor(() => expect(screen.getByText('Profile fit 98/100')).toBeInTheDocument());
      expect(screen.queryByText(/live · not yet scored/i)).not.toBeInTheDocument();
      expect(screen.getAllByText('Frontend Engineer').length).toBeGreaterThan(0);
    });

    it('lists scored rows first and the unscored rows under a "Not scored yet (N)" divider', async () => {
      installAllBridges({
        getReport: vi.fn().mockResolvedValue(
          makeWorldwideReport([
            makeWorldwideVacancy({ key: 'u-1', title: 'Unscored Newer', profileScore: null, postedAt: '2026-09-10T00:00:00.000Z' }),
            makeWorldwideVacancy({ key: 's-1', title: 'Scored Older', profileScore: 98, postedAt: '2026-08-01T00:00:00.000Z' }),
            makeWorldwideVacancy({ key: 'u-2', title: 'Unscored Older', profileScore: null, postedAt: '2026-08-02T00:00:00.000Z' }),
          ]),
        ),
      });

      render(<SearchPage />);

      await waitFor(() => expect(screen.getByRole('heading', { name: 'Not scored yet (2)' })).toBeInTheDocument());
      const rows = screen.getAllByRole('button', { name: /^(Scored|Unscored)/ }).map((row) => row.textContent ?? '');
      expect(rows[0]).toContain('Scored Older');
      expect(rows[1]).toContain('Unscored Newer');
      expect(rows[2]).toContain('Unscored Older');
    });

    it('renders one row, and warns, when a report repeats a vacancy key, while two distinct vacancies with the same title both stay', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      installAllBridges({
        getReport: vi.fn().mockResolvedValue(
          makeWorldwideReport([
            makeWorldwideVacancy({ key: 'dup-1', title: 'Repeated Role', company: 'Bjak' }),
            makeWorldwideVacancy({ key: 'dup-1', title: 'Repeated Role', company: 'Bjak' }),
            makeWorldwideVacancy({ key: 'twin-1', title: 'Twin Role', company: 'Bjak' }),
            makeWorldwideVacancy({ key: 'twin-2', title: 'Twin Role', company: 'Bjak' }),
          ]),
        ),
      });

      render(<SearchPage />);

      await waitFor(() => expect(screen.getAllByText('Twin Role').length).toBeGreaterThanOrEqual(2));
      expect(screen.getAllByRole('button', { name: /^Repeated Role/ })).toHaveLength(1);
      expect(screen.getAllByRole('button', { name: /^Twin Role/ })).toHaveLength(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('dup-1'));
    });
  });

  describe('scan mode interaction state (issue #363)', () => {
    it('never dims the results/detail pane while scanning, and keeps a saved-report row\'s safe actions active', async () => {
      const scanPromise = new Promise<GlobalRemoteReport>(() => {}); // never resolves in this test
      installAllBridges({
        getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy({ title: 'Existing Role' })])),
        runScan: vi.fn().mockReturnValue(scanPromise),
      });

      const { container } = render(<SearchPage />);
      await waitFor(() => expect(screen.getAllByText('Existing Role').length).toBeGreaterThan(0));

      enterSearchQuery('Role');
      fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
      await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());

      // No page-wide "looks disabled" opacity over the results/detail pane while a rescan is in
      // flight -- the whole point of #363 is that this used to look locked while parts of it (the
      // detail pane's actions) stayed fully clickable.
      expect(container.querySelector('.opacity-60')).toBeNull();

      // The rescan owns the view from its start; the saved report is one explicit toggle away, and
      // its row (not provisional) keeps its safe actions enabled during the rescan.
      fireEvent.click(screen.getByRole('button', { name: 'Show previous results' }));
      await waitFor(() => expect(screen.getAllByText('Existing Role').length).toBeGreaterThan(0));
      expect(container.querySelector('.opacity-60')).toBeNull();
      expect(screen.getByRole('button', { name: 'Save job' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Compare with my CV' })).toBeEnabled();
    });
  });

  it('surfaces a scan failure without losing the page', async () => {
    installAllBridges({ runScan: vi.fn().mockRejectedValue(new Error('network unreachable')) });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

    enterSearchQuery();
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    await waitFor(() => expect(screen.getByText(/network unreachable/i)).toBeInTheDocument());
    expect(screen.getAllByRole('button', { name: 'Search' })[0]!).toBeEnabled();
  });

  it('keeps the existing report, selection, page and scroll after a rescan fails', async () => {
    const vacancies = Array.from({ length: 30 }, (_, index) =>
      makeWorldwideVacancy({
        key: `ww-${index}`,
        title: `Frontend Role ${String(index).padStart(2, '0')}`,
      }),
    );
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport(vacancies)),
      runScan: vi.fn().mockRejectedValue(new Error('network unreachable')),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText('Page 1 of 2')).toBeInTheDocument());
    enterSearchQuery('Frontend');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByText('Page 2 of 2')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /Frontend Role 29/ }));

    const listScroller = screen.getByLabelText('Vacancy results');
    Object.defineProperty(listScroller, 'scrollTop', { configurable: true, value: 84, writable: true });
    fireEvent.scroll(listScroller);
    const detailScroller = screen.getByLabelText('Vacancy details');
    Object.defineProperty(detailScroller, 'scrollTop', { configurable: true, value: 128, writable: true });
    fireEvent.scroll(detailScroller);

    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    await waitFor(() => expect(screen.getByText(/network unreachable/i)).toBeInTheDocument());
    expect(screen.getByText('Page 2 of 2')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Frontend Role 29' })).toBeInTheDocument();
    expect(screen.getByLabelText('Vacancy results').scrollTop).toBe(84);
    expect(screen.getByLabelText('Vacancy details').scrollTop).toBe(128);
  });

  describe('the previous report keeps its own page, selection and scroll during a rescan', () => {
    async function openPreviousView(runScan: VacancyRadarBridge['runScan']) {
      const vacancies = Array.from({ length: 30 }, (_, index) =>
        makeWorldwideVacancy({ key: `ww-${index}`, title: `Frontend Role ${String(index).padStart(2, '0')}` }),
      );
      const harness = installProgressCapturingBridge({
        getReport: vi.fn().mockResolvedValue(makeWorldwideReport(vacancies)),
        runScan,
      });
      render(<SearchPage />);
      await waitFor(() => expect(screen.getByText('Page 1 of 2')).toBeInTheDocument());
      enterSearchQuery('Frontend');
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      await waitFor(() => expect(screen.getByText('Page 2 of 2')).toBeInTheDocument());
      fireEvent.click(screen.getByRole('button', { name: /Frontend Role 29/ }));
      const listScroller = screen.getByLabelText('Vacancy results');
      Object.defineProperty(listScroller, 'scrollTop', { configurable: true, value: 84, writable: true });
      fireEvent.scroll(listScroller);
      const detailScroller = screen.getByLabelText('Vacancy details');
      Object.defineProperty(detailScroller, 'scrollTop', { configurable: true, value: 128, writable: true });
      fireEvent.scroll(detailScroller);
      return harness;
    }

    function expectPreviousView() {
      expect(screen.getByText('Page 2 of 2')).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 2, name: 'Frontend Role 29' })).toBeInTheDocument();
      expect(screen.getByLabelText('Vacancy results').scrollTop).toBe(84);
      expect(screen.getByLabelText('Vacancy details').scrollTop).toBe(128);
    }

    const liveRow = () =>
      makeWorldwideVacancy({ key: 'live-1', title: 'Frontend Live Role', profileScore: null });

    it('restores it when a live row arrived and then the scan failed', async () => {
      let rejectScan: (error: Error) => void = () => {};
      const { emit } = await openPreviousView(
        vi.fn().mockReturnValue(new Promise<GlobalRemoteReport>((_, reject) => { rejectScan = reject; })),
      );

      fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
      emit({ sourceId: 'himalayas', vacancies: [liveRow()] });
      // The live view follows its own first row.
      await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Frontend Live Role' })).toBeInTheDocument());

      rejectScan(new Error('network unreachable'));
      await waitFor(() => expect(screen.getByText(/network unreachable/i)).toBeInTheDocument());
      expectPreviousView();
    });

    it('restores it when the person switches back during the scan, and keeps the live view for switching again', async () => {
      const { emit } = await openPreviousView(vi.fn().mockReturnValue(new Promise<GlobalRemoteReport>(() => {})));

      fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
      emit({ sourceId: 'himalayas', vacancies: [liveRow()] });
      await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Frontend Live Role' })).toBeInTheDocument());

      fireEvent.click(screen.getByRole('button', { name: 'Show previous results' }));
      await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Frontend Role 29' })).toBeInTheDocument());
      expectPreviousView();

      fireEvent.click(screen.getByRole('button', { name: /show current search/i }));
      await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Frontend Live Role' })).toBeInTheDocument());

      fireEvent.click(screen.getByRole('button', { name: 'Show previous results' }));
      await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Frontend Role 29' })).toBeInTheDocument());
      expectPreviousView();
    });
  });

  it('does not resurrect scan-start filters when Clear filters is clicked during the scan', async () => {
    let resolveScan: (report: GlobalRemoteReport) => void = () => {};
    const scanPromise = new Promise<GlobalRemoteReport>((resolve) => {
      resolveScan = resolve;
    });
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(
        makeWorldwideReport([makeWorldwideVacancy({ title: 'Previous Frontend Role' })]),
      ),
      runScan: vi.fn().mockReturnValue(scanPromise),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getAllByText('Previous Frontend Role').length).toBeGreaterThan(0));
    enterSearchQuery('Frontend');
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
    await waitFor(() => expect(screen.getByText(/searching job sites/i)).toBeInTheDocument());

    openFilters();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    resolveScan({
      ...makeWorldwideReport([makeWorldwideVacancy({ title: 'Backend Role' })]),
      runId: 'ww-run-2',
      generatedAt: '2026-08-29T12:00:00.000Z',
    });

    await waitFor(() => expect(screen.getAllByText('Backend Role').length).toBeGreaterThan(0));
    expect(screen.getByRole('searchbox', { name: 'Role or keywords' })).toHaveValue('');
  });

  it('a scan-failure Retry button re-runs the scan and clears the error on success', async () => {
    const runScan = vi
      .fn()
      .mockRejectedValueOnce(new Error('network unreachable'))
      .mockResolvedValueOnce(makeWorldwideReport([makeWorldwideVacancy()]));
    installAllBridges({ runScan });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());
    enterSearchQuery();
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
    await waitFor(() => expect(screen.getByText(/network unreachable/i)).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(runScan).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText(/search failed/i)).not.toBeInTheDocument());
    expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0);
  });

  it('a report-load-failure Retry button re-attempts hydration', async () => {
    const getReport = vi
      .fn()
      .mockRejectedValueOnce(new Error('workspace database is locked'))
      .mockResolvedValueOnce(makeWorldwideReport([makeWorldwideVacancy()]));
    installAllBridges({ getReport });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText('workspace database is locked')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(getReport).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getAllByText('Remote Frontend Engineer').length).toBeGreaterThan(0));
    expect(screen.queryByText('workspace database is locked')).not.toBeInTheDocument();
  });

  it('an engine-unavailable Check again button rechecks status and recovers once the engine reports ready', async () => {
    const getStatus = vi
      .fn()
      .mockResolvedValueOnce({
        ready: false,
        error: 'The local job cache could not be started.',
        category: 'unknown',
        canRebuild: false,
      } satisfies VacancyEngineStatus)
      .mockResolvedValueOnce({ ready: true } satisfies VacancyEngineStatus);
    installAllBridges({ getStatus });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/searching is not available right now/i)).toBeInTheDocument());
    // An unclassified failure is never offered a destructive-looking fix.
    expect(screen.queryByRole('button', { name: /rebuild job cache/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /check again/i }));

    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByText(/searching is not available right now/i)).not.toBeInTheDocument(),
    );
  });

  describe('damaged job cache (#441)', () => {
    const CORRUPT: VacancyEngineStatus = {
      ready: false,
      error:
        'The local job cache is damaged and cannot be opened. It only holds downloaded vacancies and the sponsor register. Your CVs, applications and letters are stored separately and are safe.',
      category: 'corrupt',
      canRebuild: true,
      details: 'Failed to run the query CREATE INDEX discovery_runs_generated_at_idx ON <data folder>/vacancy-engine.db',
    };

    it('explains the damage in plain words, hides SQL behind technical details, and disables scanning', async () => {
      installAllBridges({ getStatus: vi.fn().mockResolvedValue(CORRUPT) });
      render(<SearchPage />);

      await waitFor(() => expect(screen.getByText(/the local job cache is damaged/i)).toBeInTheDocument());
      expect(screen.getByText(/your cvs, applications and letters are stored separately and are safe/i)).toBeInTheDocument();
      // The raw text is in the DOM only inside the closed disclosure.
      const disclosure = screen.getByText('Show technical details').closest('details');
      expect(disclosure).not.toHaveAttribute('open');
      expect(screen.getByRole('button', { name: 'Search' })).toBeDisabled();
      expect(screen.getByRole('button', { name: /browse all vacancies/i })).toBeDisabled();
      expect(screen.queryByRole('button', { name: /run the first scan/i })).not.toBeInTheDocument();
    });

    it('rebuilds with one click and returns to a scannable state without a restart', async () => {
      const getStatus = vi.fn().mockResolvedValueOnce(CORRUPT).mockResolvedValue({ ready: true } satisfies VacancyEngineStatus);
      const rebuildCache = vi.fn().mockResolvedValue({ ok: true, retainedFileName: 'vacancy-engine.db.damaged-1', sponsorRefresh: 'ok' });
      installAllBridges({ getStatus, rebuildCache });
      render(<SearchPage />);

      fireEvent.click(await screen.findByRole('button', { name: /rebuild job cache/i }));

      await waitFor(() => expect(rebuildCache).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));
      expect(await screen.findByText(/the damaged copy was kept as vacancy-engine\.db\.damaged-1/i)).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByText(/the local job cache is damaged/i)).not.toBeInTheDocument());
      // The sidebar reads the same reading, so it clears at once instead of at its next poll (#477).
      expect(getEngineHealth()).toEqual({ state: 'ready' });
    });

    it('offers no rebuild for a locked cache', async () => {
      installAllBridges({
        getStatus: vi.fn().mockResolvedValue({
          ready: false,
          error: 'The local job cache is in use by another process.',
          category: 'locked',
          canRebuild: false,
        } satisfies VacancyEngineStatus),
      });
      render(<SearchPage />);
      await waitFor(() => expect(screen.getByText(/in use by another process/i)).toBeInTheDocument());
      expect(screen.queryByRole('button', { name: /rebuild job cache/i })).not.toBeInTheDocument();
    });
  });

  it('saves the selected vacancy through the workspace IPC', async () => {
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
    });
    const created: SavedJobRecord = {
      id: 'saved-1',
      vacancyKey: 'ww-1',
      role: 'Remote Frontend Engineer',
      company: 'Acme Corp',
      location: 'Worldwide',
      salary: 'from USD 120,000/yr',
      arrangement: null,
      verification: 'Not available for this vacancy',
      matchPercent: null,
      sourceUrl: 'https://example.invalid/jobs/ww-1',
      notes: '',
      status: 'considering',
      savedAt: '2026-08-29T12:00:00.000Z',
      gapAnalysis: null,
      gapAnalysisAt: null,
    };
    const workspace = installWorkspaceBridge({ createSavedJob: vi.fn().mockResolvedValue(created) });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save job' })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Save job' }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Saved' })).toBeInTheDocument());
    expect(workspace.createSavedJob).toHaveBeenCalledWith({
      role: 'Remote Frontend Engineer',
      company: 'Acme Corp',
      location: 'Worldwide',
      vacancyKey: 'ww-1',
      salary: 'from USD 120,000/yr',
      arrangement: 'full_time',
      verification: 'Not available for this vacancy',
      matchPercent: 75,
      sourceUrl: 'https://example.invalid/jobs/ww-1',
      status: 'considering',
    });
  });

  it('starts preparation directly from Search and opens the Review & apply workspace in place (#657)', async () => {
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
    });
    const getApplicationAttempt = vi.fn().mockResolvedValue({
      id: 'attempt-search-1',
      role: 'Remote Frontend Engineer',
      company: 'Acme Corp',
      canonicalUrl: 'https://example.invalid/jobs/ww-1',
      checkpoint: 'tailoring',
      checkpointDetail: '',
      updatedAt: '2026-09-01T00:00:00.000Z',
    });
    window.workspace.getApplicationAttempt = getApplicationAttempt;
    const pipeline = window.applicationPipeline;

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply' })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    await waitFor(() => expect(pipeline.startFromVacancy).toHaveBeenCalledWith('ww-1'));
    // No tab switch and no dialog: the workspace replaces the detail pane, the results stay.
    const workspace = await screen.findByRole('region', { name: 'Remote Frontend Engineer at Acme Corp' });
    expect(getApplicationAttempt).toHaveBeenCalledWith('attempt-search-1');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(within(workspace).getByRole('heading', { level: 2 })).toHaveFocus();
    expect(within(workspace).getByRole('status', { name: '' })).toHaveTextContent('Writing your CV for this job');
    expect(document.querySelector('[data-result-key="ww-1"]')).not.toBeNull();

    // Back returns to the vacancy with focus on the control that opened the workspace.
    fireEvent.click(within(workspace).getByRole('button', { name: 'Back to the vacancy' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply' })).toHaveFocus());
    expect(screen.getByRole('button', { name: 'Saved' })).toBeInTheDocument();
  });

  it('closing a workspace opened with no vacancy selected moves focus to a stable place on Search (#657 review)', async () => {
    const vacancies = Array.from({ length: 30 }, (_, index) =>
      makeWorldwideVacancy({ key: `ww-${index}`, title: `Frontend Role ${String(index).padStart(2, '0')}` }),
    );
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport(vacancies)),
    });
    window.workspace.getApplicationAttempt = vi.fn().mockResolvedValue({
      id: 'attempt-notified',
      role: 'Notified Role',
      company: 'Notify Co',
      canonicalUrl: 'https://example.invalid/jobs/n',
      checkpoint: 'tailoring',
      checkpointDetail: '',
      updatedAt: '2026-09-01T00:00:00.000Z',
    });

    let setOuter: ((update: (current: SearchSessionState) => SearchSessionState) => void) | undefined;
    function Harness() {
      const [session, setSession] = useState(createSearchSessionState());
      setOuter = setSession;
      return <SearchPage session={session} onSessionChange={setSession} />;
    }
    render(<Harness />);
    // The selected vacancy is on page 1; page 2 is on screen, so neither Apply nor the vacancy heading
    // is there. The notification then opens the workspace in place, as App does.
    await waitFor(() => expect(screen.getByText('Page 1 of 2')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByText('Page 2 of 2')).toBeInTheDocument());
    act(() => setOuter!((current) => ({ ...current, applyAttemptId: 'attempt-notified' })));
    const workspace = await screen.findByRole('region', { name: 'Notified Role at Notify Co' });
    fireEvent.click(within(workspace).getByRole('button', { name: 'Back to results' }));

    await waitFor(() => expect(screen.queryByTestId('apply-workspace')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();
    const firstResult = document.querySelector<HTMLElement>('[data-result-key]');
    expect(firstResult).not.toBeNull();
    await waitFor(() => expect(firstResult).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
  });

  it('a skip in the allowlisted review opened from the Search workspace keeps an Undo that restores and reopens it (#657 review)', async () => {
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
    });
    let current: Record<string, unknown> = {
      id: 'attempt-search-1',
      role: 'Remote Frontend Engineer',
      company: 'Acme Corp',
      canonicalUrl: 'https://example.invalid/jobs/ww-1',
      checkpoint: 'ready',
      checkpointDetail: 'Ready for review.',
      updatedAt: '2026-09-01T00:00:00.000Z',
    };
    window.workspace.getApplicationAttempt = vi.fn(async () => current) as unknown as typeof window.workspace.getApplicationAttempt;
    const updateApplicationAttempt = vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      current = { ...current, ...patch, updatedAt: '2026-09-01T00:05:00.000Z' };
      return current;
    });
    window.workspace.updateApplicationAttempt = updateApplicationAttempt as unknown as typeof window.workspace.updateApplicationAttempt;
    const closeReview = vi.fn().mockResolvedValue(undefined);
    window.applicationPipeline.postingVerification = vi.fn().mockResolvedValue(null);
    (window as unknown as { applicationExecutor: unknown }).applicationExecutor = {
      resolveTargetPolicyId: vi.fn().mockResolvedValue('some-real-policy'),
      openReview: vi.fn().mockResolvedValue({
        snapshot: {
          generation: 1, fields: [], submitControls: [], capturedAt: '2026-01-01T00:00:00.000Z',
          challengeDetected: false, activeFrameId: 0, pageStateFingerprint: 'fingerprint',
        },
        screenshotBase64: 'ZmFrZQ==',
        readiness: {
          ready: true, verifiedFilledCount: 0, discoveredFieldCount: 0, requiredFieldCount: 0, requiredFieldsSatisfied: 0, blockers: [],
        },
        handoffShown: false,
      }),
      applyFieldMap: vi.fn(),
      submitReview: vi.fn(),
      closeReview,
      hideHandoff: vi.fn().mockResolvedValue(undefined),
    };

    render(<LiveAnnouncerProvider><SearchPage /></LiveAnnouncerProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', { name: /^skip$/i }));

    await waitFor(() => expect(updateApplicationAttempt).toHaveBeenCalledWith('attempt-search-1', { checkpoint: 'skipped' }));
    expect(await screen.findByText('Skipped Remote Frontend Engineer at Acme Corp.')).toBeInTheDocument();
    expect(screen.queryByTestId('apply-workspace')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(updateApplicationAttempt).toHaveBeenCalledWith('attempt-search-1', { checkpoint: 'ready', checkpointDetail: 'Ready for review.' }),
    );
    expect(await screen.findByTestId('apply-workspace')).toBeInTheDocument();
  });

  it('the Search workspace undo writes nothing once the application moved on from skipped (#657 review)', async () => {
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
    });
    const ready = {
      id: 'attempt-search-1', role: 'Remote Frontend Engineer', company: 'Acme Corp', canonicalUrl: 'https://example.invalid/jobs/ww-1',
      checkpoint: 'ready', checkpointDetail: '', updatedAt: '2026-09-01T00:00:00.000Z',
    };
    let current: Record<string, unknown> = ready;
    window.workspace.getApplicationAttempt = vi.fn(async () => current) as unknown as typeof window.workspace.getApplicationAttempt;
    const updateApplicationAttempt = vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      current = { ...current, ...patch };
      return current;
    });
    window.workspace.updateApplicationAttempt = updateApplicationAttempt as unknown as typeof window.workspace.updateApplicationAttempt;
    window.applicationPipeline.postingVerification = vi.fn().mockResolvedValue(null);
    (window as unknown as { applicationExecutor: unknown }).applicationExecutor = {
      resolveTargetPolicyId: vi.fn().mockResolvedValue('some-real-policy'),
      openReview: vi.fn().mockResolvedValue({
        snapshot: { generation: 1, fields: [], submitControls: [], capturedAt: '2026-01-01T00:00:00.000Z', challengeDetected: false, activeFrameId: 0, pageStateFingerprint: 'f' },
        screenshotBase64: 'ZmFrZQ==',
        readiness: { ready: true, verifiedFilledCount: 0, discoveredFieldCount: 0, requiredFieldCount: 0, requiredFieldsSatisfied: 0, blockers: [] },
        handoffShown: false,
      }),
      applyFieldMap: vi.fn(),
      submitReview: vi.fn(),
      closeReview: vi.fn().mockResolvedValue(undefined),
      hideHandoff: vi.fn().mockResolvedValue(undefined),
    };

    render(<LiveAnnouncerProvider><SearchPage /></LiveAnnouncerProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    fireEvent.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: /^skip$/i }));
    await screen.findByText('Skipped Remote Frontend Engineer at Acme Corp.');

    // Something else recorded a submission meanwhile: undo must not overwrite it.
    current = { ...current, checkpoint: 'user_reported' };
    updateApplicationAttempt.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(window.workspace.getApplicationAttempt).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument());
    expect(updateApplicationAttempt).not.toHaveBeenCalled();
  });

  it('reports a failed save on the vacancy rather than silently doing nothing', async () => {
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
    });
    installWorkspaceBridge({ createSavedJob: vi.fn().mockRejectedValue(new Error('workspace database is locked')) });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save job' })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Save job' }));

    await waitFor(() => expect(screen.getByText(/workspace database is locked/i)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Save job' })).toBeEnabled();
  });

  it('keeps the salary evidence provider and source key out of the default detail view', async () => {
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(
        makeWorldwideReport([
          makeWorldwideVacancy({
            provider: 'workable_global',
            salaryProvider: 'himalayas',
            salarySourceKey: 'himalayas:salary-copy',
            salarySourceUrl: 'https://example.invalid/himalayas/salary-copy',
            salaryProvenance: 'reviewed_structured',
            normalizedAnnualMinimum: 120_000,
            normalizedCurrency: 'USD',
            normalizationMethod: 'advertised_annual',
          }),
        ]),
      ),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Remote Frontend Engineer' })).toBeInTheDocument());
    expect(screen.queryByText('Himalayas (himalayas:salary-copy)')).not.toBeInTheDocument();
  });

  it('opens the CV assistant on demand for the selected vacancy', async () => {
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(
        makeWorldwideReport([
          makeWorldwideVacancy(),
          makeWorldwideVacancy({ key: 'ww-2', title: 'Frontend Developer', company: 'Freeday', profileScore: 40 }),
        ]),
      ),
    });

    render(<SearchPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: /compare with my cv/i })).toBeInTheDocument());

    // The assistant is an affordance, not something mounted for every row up front.
    expect(screen.queryByText('CV assistant')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('Frontend Developer'));
    fireEvent.click(screen.getByRole('button', { name: /compare with my cv/i }));

    await waitFor(() => expect(screen.getByText('CV assistant')).toBeInTheDocument());
    // It receives the row the user picked, not the first one in the report.
    expect(screen.getByText(/freeday, worldwide/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /hide cv assistant/i })).toBeInTheDocument();
  });
});

describe('SearchPage live announcements (issue #456)', () => {
  const announcer = () => screen.getByTestId('live-announcer');
  const arrivals = (count: number, prefix: string) =>
    Array.from({ length: count }, (_, index) =>
      makeWorldwideVacancy({ key: `${prefix}-${index}`, title: `Frontend ${prefix} ${index}`, profileScore: null }),
    );

  function renderAnnounced() {
    return render(
      <LiveAnnouncerProvider>
        <SearchPage />
      </LiveAnnouncerProvider>,
    );
  }

  it('announces the start, throttled progress and the final count, and marks the results busy meanwhile', async () => {
    let resolveScan: (report: GlobalRemoteReport) => void = () => {};
    const scanPromise = new Promise<GlobalRemoteReport>((resolve) => {
      resolveScan = resolve;
    });
    const { emit } = installProgressCapturingBridge({ runScan: vi.fn().mockReturnValue(scanPromise) });

    renderAnnounced();
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());
    expect(announcer()).toHaveTextContent('');

    enterSearchQuery('frontend');
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
    await waitFor(() => expect(announcer()).toHaveTextContent('Scan started'));

    // Under the step nothing new is spoken, so a trickle of arrivals does not flood the reader.
    emit({ sourceId: 'himalayas', vacancies: arrivals(10, 'a') });
    await waitFor(() => expect(screen.getAllByText('Frontend a 0').length).toBeGreaterThan(0));
    expect(announcer()).toHaveTextContent('Scan started');
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();

    emit({ sourceId: 'jobicy', vacancies: arrivals(30, 'b') });
    await waitFor(() => expect(announcer()).toHaveTextContent('40 live vacancies so far'));

    resolveScan(makeWorldwideReport(arrivals(3, 'final')));
    await waitFor(() => expect(announcer()).toHaveTextContent('Scan finished, 3 vacancies'));
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it('announces a failed scan instead of a finish', async () => {
    installProgressCapturingBridge({ runScan: vi.fn().mockRejectedValue(new Error('scan failed: source timed out')) });

    renderAnnounced();
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());
    enterSearchQuery('frontend');
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    await waitFor(() => expect(announcer()).toHaveTextContent('The scan stopped with an error'));
    expect(announcer()).not.toHaveTextContent(/finished/i);
  });

  it('issue #561: a zero-match scan keeps the previous report and says what it checked', async () => {
    const previous = makeWorldwideReport([makeWorldwideVacancy({ key: 'old-1', title: 'Earlier Frontend Role' })]);
    const empty = makeWorldwideReport([]);
    empty.statistics.rawRowsFetched = 13_310;
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(previous),
      runScan: vi.fn().mockResolvedValue(empty),
    });
    render(<SearchPage />);

    expect((await screen.findAllByText('Earlier Frontend Role')).length).toBeGreaterThan(0);
    enterSearchQuery('Senior Frontend Developer React TypeScript');
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Search' })[0]!).toBeEnabled());
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    expect(await screen.findByText(/Checked 13,310 listings\. Try fewer words or a related title\./)).toBeInTheDocument();
    expect(screen.getByText(/Your previous results are still shown/)).toBeInTheDocument();
    expect(screen.getAllByText('Earlier Frontend Role').length).toBeGreaterThan(0);
    expect(screen.queryByText('No vacancies found')).not.toBeInTheDocument();
  });

  it('issue #577: after a restart the kept report is shown with the zero-match notice', async () => {
    const kept = makeWorldwideReport([makeWorldwideVacancy({ key: 'old-1', title: 'Earlier Frontend Role' })]);
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(kept),
      getReportSummary: vi.fn().mockResolvedValue({
        runId: kept.runId,
        generatedAt: kept.generatedAt,
        vacancyCount: 1,
        keptAfterZeroMatch: { checked: 13_310 },
      }),
    });
    render(<SearchPage />);

    expect((await screen.findAllByText('Earlier Frontend Role')).length).toBeGreaterThan(0);
    expect(await screen.findByText(/Checked 13,310 listings\. Try fewer words or a related title\./)).toBeInTheDocument();
    expect(screen.getByText(/Your previous results are still shown/)).toBeInTheDocument();
  });

  it('issue #577: a normal start shows no zero-match notice', async () => {
    const report = makeWorldwideReport([makeWorldwideVacancy({ key: 'old-1', title: 'Earlier Frontend Role' })]);
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(report),
      getReportSummary: vi.fn().mockResolvedValue({ runId: report.runId, generatedAt: report.generatedAt, vacancyCount: 1 }),
    });
    render(<SearchPage />);

    expect((await screen.findAllByText('Earlier Frontend Role')).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Your previous results are still shown/)).not.toBeInTheDocument();
  });

  it('issue #561: a first zero-match scan shows the checked count in the empty state', async () => {
    const empty = makeWorldwideReport([]);
    empty.statistics.rawRowsFetched = 500;
    installAllBridges({ getReport: vi.fn().mockResolvedValue(null), runScan: vi.fn().mockResolvedValue(empty) });
    render(<SearchPage />);

    enterSearchQuery('very narrow phrase');
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Search' })[0]!).toBeEnabled());
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);

    expect(await screen.findByText(/Checked 500 listings, none matched/)).toBeInTheDocument();
  });
});

describe('SearchPage search plan (#686)', () => {
  const PLAN = {
    schemaVersion: 1 as const,
    revision: 2,
    updatedAt: '2026-10-29T10:00:00.000Z',
    primaryFunction: 'Frontend engineering',
    variants: [
      { id: 'react-developer', title: 'React developer', language: '', origin: 'user' as const },
      { id: 'ui-engineer', title: 'UI engineer', language: '', origin: 'user' as const },
    ],
    markets: [],
    suggestions: [],
  };

  it('shows no plan switch and sends the unchanged request when no title is approved', async () => {
    const bridge = installAllBridges({ runScan: vi.fn().mockResolvedValue(makeWorldwideReport([])) });
    render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

    expect(screen.queryByRole('checkbox', { name: /approved title/i })).not.toBeInTheDocument();
    enterSearchQuery('react developer');
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
    await waitFor(() => expect(bridge.runScan).toHaveBeenCalledWith({ mode: 'query', query: 'react developer' }));
  });

  it('leaves the plan off until the person turns it on, shows what it adds, and remembers the choice', async () => {
    window.localStorage.removeItem('ovr.search.useSearchPlan');
    const bridge = installAllBridges({
      runScan: vi.fn().mockResolvedValue(makeWorldwideReport([])),
      getSearchPlan: vi.fn().mockResolvedValue({ status: 'ok', plan: PLAN }),
    });
    const first = render(<SearchPage />);
    await waitFor(() => expect(screen.getByText(/no search yet/i)).toBeInTheDocument());

    // Default OFF: approving titles never silently widens an unrelated search.
    const toggle = await screen.findByRole('checkbox', { name: 'Also search my 2 approved titles' });
    expect(toggle).not.toBeChecked();
    expect(screen.queryByTestId('search-plan-titles')).not.toBeInTheDocument();
    enterSearchQuery('react developer');
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
    await waitFor(() => expect(bridge.runScan).toHaveBeenCalledWith({ mode: 'query', query: 'react developer' }));

    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Search' })[0]).toBeEnabled());
    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
    expect(screen.getByTestId('search-plan-titles')).toHaveTextContent('(React developer, UI engineer)');
    fireEvent.click(screen.getAllByRole('button', { name: 'Search' })[0]!);
    await waitFor(() => expect(bridge.runScan).toHaveBeenCalledTimes(2));
    expect(bridge.runScan).toHaveBeenLastCalledWith({ mode: 'query', query: 'react developer', useSearchPlan: true });

    // The choice is remembered for the next visit.
    first.unmount();
    render(<SearchPage />);
    expect(await screen.findByRole('checkbox', { name: 'Also search my 2 approved titles' })).toBeChecked();
    window.localStorage.removeItem('ovr.search.useSearchPlan');
  });

  it('says so when the saved plan cannot be read, instead of quietly offering no plan', async () => {
    installAllBridges({
      runScan: vi.fn().mockResolvedValue(makeWorldwideReport([])),
      getSearchPlan: vi.fn().mockResolvedValue({
        status: 'unreadable',
        reason: 'damaged',
        message: 'Your search plan file is damaged: it is not valid JSON.',
        fileName: 'search-plan-v1.json',
      }),
    });
    render(<SearchPage />);
    expect(await screen.findByText(/Your search plan file is damaged\. Your search plan file is damaged: it is not valid JSON\./)).toBeInTheDocument();
    expect(screen.getByText(/Searches use only what you type/)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /approved title/i })).not.toBeInTheDocument();
  });

  it('shows why a run that asked for the plan ran without it', async () => {
    const report: GlobalRemoteReport = {
      ...makeFocusedReport([makeWorldwideVacancy({ key: 'a', title: 'React Developer', url: 'https://example.invalid/a' })], { role: 'React developer' }),
      searchPlanStatus: {
        state: 'empty_at_start',
        message: 'Your search plan had no approved titles when this search started, so only the typed query was searched.',
      },
    };
    installAllBridges({ getReport: vi.fn().mockResolvedValue(report) });
    render(<SearchPage />);
    expect(await screen.findByText(/had no approved titles when this search started/)).toBeInTheDocument();
  });

  it('shows a result found under another approved title, with what found it, and warns about partial coverage', async () => {
    const report: GlobalRemoteReport = {
      ...makeFocusedReport(
        [
          makeWorldwideVacancy({ key: 'a', title: 'React Developer', url: 'https://example.invalid/a' }),
          makeWorldwideVacancy({
            key: 'b',
            title: 'Senior UI Engineer',
            url: 'https://example.invalid/b',
            queryProvenance: {
              planRevision: 2,
              matchedLocally: [{ variantId: 'ui-engineer', query: 'UI engineer', language: null }],
              fetchedBy: [{ variantId: 'ui-engineer', query: 'UI engineer', language: null, provider: 'jobicy' }],
            },
          }),
        ],
        { role: 'React developer' },
      ),
      searchPlan: {
        planRevision: 2,
        primaryFunction: 'Frontend engineering',
        markets: [],
        workingLanguages: [],
        queries: [
          { variantId: 'literal', query: 'React developer', language: null },
          { variantId: 'ui-engineer', query: 'UI engineer', language: null },
        ],
        variants: [
          {
            variantId: 'ui-engineer',
            query: 'UI engineer',
            language: null,
            handling: 'partial',
            reason: 'Some sources were not asked.',
            attempts: 2,
            providersQueried: ['jobicy'],
            providersNotAsked: ['himalayas'],
          },
        ],
        literal: { handling: 'sent_upstream', reason: null, attempts: 10, providersQueried: ['jobicy'], providersNotAsked: [] },
        envelope: { maxRequests: 12, maxDurationMs: 120_000, maxResults: 1_500 },
        budgetScope: { unit: 'network_attempt', includes: 'the plan', excludes: 'sponsor lookups' },
        usage: { attempts: 12, literalAttempts: 10, variantAttempts: 2, refusedCalls: 1, refusedFollowUps: 0, elapsedMs: 100, matchingRows: 2, trimmedRows: 0, outsideEnvelopeAttempts: 0 },
        criteria: [],
        providersNeverAsked: ['himalayas'],
        coverage: 'partial',
        coverageReason: '1 of 1 approved title was not fully searched.',
      },
    };
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(report),
      getSearchPlan: vi.fn().mockResolvedValue({ status: 'ok', plan: PLAN }),
    });
    render(<SearchPage />);

    // The typed query is "React developer", yet the row found under "UI engineer" is not hidden.
    expect((await screen.findAllByText('Senior UI Engineer')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('React Developer').length).toBeGreaterThan(0);
    expect(screen.getByText(/Your search plan used up its shared allowance: 1 of 1 approved title \(UI engineer\) could not be fully searched/)).toBeInTheDocument();
    fireEvent.click(screen.getAllByText('Senior UI Engineer')[0]!);
    expect(await screen.findByText('Found with')).toBeInTheDocument();
    expect(screen.getByText(/UI engineer\. Returned by the source for: UI engineer at/)).toBeInTheDocument();
  });
});

describe('SearchPage posting liveness (#720)', () => {
  function liveView(vacancyKey: string, state: 'open' | 'closed' | 'not_checked' | 'unverifiable') {
    const checked = state === 'open' || state === 'closed';
    return {
      vacancyKey,
      state,
      checkedAt: checked ? new Date().toISOString() : null,
      source: checked ? 'ashby' : null,
      sourceRef: checked ? 'api.ashbyhq.com/posting-api/job-board/{board}' : null,
      reason: state === 'closed' ? ('not_listed' as const) : null,
      checkable: state !== 'unverifiable',
    };
  }

  function withLiveness(check: ApplicationPipelineBridge['checkPostingLiveness']) {
    const pipeline = window.applicationPipeline;
    const read = vi.fn(async (keys: string[]) => keys.map((key) => liveView(key, 'not_checked')));
    Object.assign(pipeline, { postingLiveness: read, checkPostingLiveness: check });
    return { pipeline, read };
  }

  it('reads the visible rows without a check, then checks the shown result once and puts its state beside the score', async () => {
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy(), makeWorldwideVacancy({ key: 'ww-2', title: 'Second role', contentHash: 'h2' })])),
    });
    const check = vi.fn(async (key: string) => liveView(key, 'open'));
    const { read } = withLiveness(check);

    render(<SearchPage />);
    await waitFor(() => expect(check).toHaveBeenCalledWith('ww-1'));
    expect(read).toHaveBeenCalledWith(['ww-1', 'ww-2']);
    const card = await waitFor(() => {
      const row = document.querySelector('[data-result-key="ww-1"]') as HTMLElement;
      expect(within(row).getByTestId('posting-liveness')).toHaveTextContent('Open');
      return row;
    });
    expect(card).toBeInTheDocument();
    expect(within(document.querySelector('[data-result-key="ww-2"]') as HTMLElement).getByTestId('posting-liveness')).toHaveTextContent('Not checked yet');
    expect(check).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getAllByText('Second role')[0]!);
    await waitFor(() => expect(check).toHaveBeenCalledWith('ww-2'));
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('a closed result cannot start from the primary action; "Prepare anyway" is the explicit secondary path', async () => {
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
    });
    const { pipeline } = withLiveness(vi.fn(async (key: string) => liveView(key, 'closed')));

    render(<SearchPage />);
    const primary = await screen.findByRole('button', { name: 'Apply' });
    await waitFor(() => expect(primary).toBeDisabled());
    fireEvent.click(primary);
    expect(pipeline.startFromVacancy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Prepare anyway' }));
    await waitFor(() => expect(pipeline.startFromVacancy).toHaveBeenCalledWith('ww-1'));
    expect(await screen.findByTestId('apply-workspace')).toBeInTheDocument();
  });

  it('an older bridge without liveness still shows "Not checked yet" beside the score and never fails the page', async () => {
    installAllBridges({
      getReport: vi.fn().mockResolvedValue(makeWorldwideReport([makeWorldwideVacancy()])),
    });
    render(<SearchPage />);
    const row = await waitFor(() => {
      const found = document.querySelector('[data-result-key="ww-1"]');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(within(row).getByTestId('posting-liveness')).toHaveTextContent('Not checked yet');
    expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();
  });
});
