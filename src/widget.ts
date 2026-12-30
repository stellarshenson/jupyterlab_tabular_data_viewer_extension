import { Widget } from '@lumino/widgets';
import { requestAPI, fetchColumnStats, fetchUniqueValues } from './request';
import { ColumnStatsModal, FilterModal, DownloadModal } from './modal';
import { URLExt } from '@jupyterlab/coreutils';
import { ServerConnection } from '@jupyterlab/services';
import { TranslationBundle } from '@jupyterlab/translation';

/**
 * Extensions claimed for SQLite. Single source of truth: `index.ts` registers
 * the file type from this list and the export guard tests against it, so
 * adding one here cannot leave the two disagreeing.
 */
export const SQLITE_EXTENSIONS = ['.db', '.sqlite', '.sqlite3', '.db3'];

/**
 * Display labels for the datasource type reported by the backend
 */
const SOURCE_LABELS: { [key: string]: string } = {
  sqlite: 'SQLite',
  parquet: 'Parquet',
  excel: 'Excel',
  csv: 'CSV',
  tsv: 'TSV'
};

/**
 * Column metadata interface
 */
interface IColumnMetadata {
  name: string;
  type: string;
}

/**
 * Filter specification interface
 */
interface IFilterSpec {
  type: 'text' | 'number';
  value: string;
  operator?: string;
  valueList?: string[]; // For multi-select filter
}

/**
 * Parquet viewer widget
 */
export class TabularDataViewer extends Widget {
  private _filePath: string;
  private _columns: IColumnMetadata[] = [];
  private _data: any[] = [];
  private _totalRows = 0;
  private _unfilteredTotalRows = 0;
  private _currentOffset = 0;
  private _limit: number;
  private _loading = false;
  // A reset load asked for while a fetch was in flight, run when it ends
  private _reloadPending = false;
  private _hasMore = true;
  private _filters: { [key: string]: IFilterSpec } = {};
  private _sortBy: string | null = null;
  private _sortOrder: 'asc' | 'desc' = 'asc';
  private _fileSize = 0;
  private _caseInsensitive = false;
  private _useRegex = false;
  private _columnWidths: Map<string, number> = new Map();
  private _resizing: {
    columnName: string;
    startX: number;
    startWidth: number;
  } | null = null;

  private _headerStrip: HTMLDivElement;
  private _headerTable: HTMLTableElement;
  private _tableContainer: HTMLDivElement;
  private _table: HTMLTableElement;
  private _colgroup: HTMLTableColElement;
  private _thead: HTMLTableSectionElement;
  private _tbody: HTMLTableSectionElement;
  private _filterRow: HTMLTableRowElement;
  private _headerRow: HTMLTableRowElement;
  private _statusBar: HTMLDivElement;
  private _statusLeft: HTMLDivElement;
  private _statusRight: HTMLDivElement;
  private _statusLoading: HTMLDivElement;
  private _caseInsensitiveCheckbox: HTMLInputElement;
  private _regexCheckbox: HTMLInputElement;
  private _setLastContextMenuRow: (row: any) => void;
  private _cleanupHighlight: (() => void) | null = null;
  private _menuObserver: MutationObserver | null = null;
  private _maxCellCharacters: number = 100;
  private _maxUniqueValues: number = 100;
  private _selectedRow: HTMLTableRowElement | null = null;
  private _sheets: string[] = [];
  private _activeSheet: string | null = null;
  private _sourceType = '';
  private _sheetBar: HTMLDivElement;
  private _loadingOverlay: HTMLDivElement;
  private _loadingTimer: number | null = null;
  // Requests in flight; the spinner and "Loading..." stay until it is 0
  private _waits = 0;
  // The control whose statistics or filter dialog is waiting for its data
  private _dialogPending: HTMLElement | null = null;
  private _trans: TranslationBundle;
  // The open modal, so disposing the viewer disposes it too
  private _modal: Widget | null = null;

  constructor(
    trans: TranslationBundle,
    filePath: string,
    setLastContextMenuRow: (row: any) => void,
    maxCellCharacters: number = 100,
    maxUniqueValues: number = 100,
    rowsPerPage: number = 500
  ) {
    super();
    this._trans = trans;
    this._filePath = filePath;
    this._setLastContextMenuRow = setLastContextMenuRow;
    this._maxCellCharacters = maxCellCharacters;
    this._maxUniqueValues = maxUniqueValues;
    this._limit = rowsPerPage;
    this.addClass('jp-TabularDataViewer');

    // The header rows sit in a strip outside the body's scroller, so the
    // vertical scrollbar track starts below them. The strip follows the body's
    // scrollLeft, and both tables carry the same column widths.
    this._headerStrip = document.createElement('div');
    this._headerStrip.className = 'jp-TabularDataViewer-headerStrip';
    this._headerTable = document.createElement('table');
    this._headerTable.className = 'jp-TabularDataViewer-table';

    // Create table container (scrollable, carries both scrollbars)
    this._tableContainer = document.createElement('div');
    this._tableContainer.className = 'jp-TabularDataViewer-container';

    // Create table
    this._table = document.createElement('table');
    this._table.className = 'jp-TabularDataViewer-table';
    this._colgroup = document.createElement('colgroup');

    this._thead = document.createElement('thead');
    this._thead.className = 'jp-TabularDataViewer-thead';

    this._tbody = document.createElement('tbody');
    this._tbody.className = 'jp-TabularDataViewer-tbody';

    // Create filter row
    this._filterRow = document.createElement('tr');
    this._filterRow.className = 'jp-TabularDataViewer-filterRow';

    // Create header row
    this._headerRow = document.createElement('tr');
    this._headerRow.className = 'jp-TabularDataViewer-headerRow';

    this._thead.appendChild(this._filterRow);
    this._thead.appendChild(this._headerRow);

    this._headerTable.appendChild(this._thead);
    this._headerStrip.appendChild(this._headerTable);
    this._table.appendChild(this._colgroup);
    this._table.appendChild(this._tbody);
    this._tableContainer.appendChild(this._table);

    // Create status bar (outside scroll container)
    this._statusBar = document.createElement('div');
    this._statusBar.className = 'jp-TabularDataViewer-statusBar';

    this._statusLeft = document.createElement('div');
    this._statusLeft.className = 'jp-TabularDataViewer-statusLeft';

    // Create middle section with case-insensitive checkbox
    const statusMiddle = document.createElement('div');
    statusMiddle.className = 'jp-TabularDataViewer-statusMiddle';

    const checkboxLabel = document.createElement('label');
    checkboxLabel.className = 'jp-TabularDataViewer-caseInsensitiveLabel';

    this._caseInsensitiveCheckbox = document.createElement('input');
    this._caseInsensitiveCheckbox.type = 'checkbox';
    this._caseInsensitiveCheckbox.className =
      'jp-TabularDataViewer-caseInsensitiveCheckbox';
    this._caseInsensitiveCheckbox.checked = this._caseInsensitive;
    this._caseInsensitiveCheckbox.addEventListener('change', () => {
      this._caseInsensitive = this._caseInsensitiveCheckbox.checked;
      this._loadData(true);
    });

    const checkboxText = document.createElement('span');
    checkboxText.textContent = this._trans.__(' Case insensitive');

    checkboxLabel.appendChild(this._caseInsensitiveCheckbox);
    checkboxLabel.appendChild(checkboxText);
    statusMiddle.appendChild(checkboxLabel);

    // Create regex checkbox
    const regexLabel = document.createElement('label');
    regexLabel.className = 'jp-TabularDataViewer-regexLabel';

    this._regexCheckbox = document.createElement('input');
    this._regexCheckbox.type = 'checkbox';
    this._regexCheckbox.className = 'jp-TabularDataViewer-regexCheckbox';
    this._regexCheckbox.checked = this._useRegex;
    this._regexCheckbox.addEventListener('change', () => {
      this._useRegex = this._regexCheckbox.checked;
      this._loadData(true);
    });

    const regexText = document.createElement('span');
    regexText.textContent = this._trans.__(' Use regex');

    regexLabel.appendChild(this._regexCheckbox);
    regexLabel.appendChild(regexText);
    statusMiddle.appendChild(regexLabel);

    this._statusRight = document.createElement('div');
    this._statusRight.className = 'jp-TabularDataViewer-statusRight';
    // Announces the new row count after a filter
    this._statusRight.setAttribute('role', 'status');

    // A live region of its own beside the row count, not around it: each
    // announces only its own text. Not on the spinner overlay: this is the
    // element that actually gains text ("Loading...") when a fetch starts.
    this._statusLoading = document.createElement('div');
    this._statusLoading.className = 'jp-TabularDataViewer-statusLoading';
    this._statusLoading.setAttribute('role', 'status');

    this._statusBar.appendChild(this._statusLeft);
    this._statusBar.appendChild(statusMiddle);
    this._statusBar.appendChild(this._statusLoading);
    this._statusBar.appendChild(this._statusRight);

    // Sheet bar (only shown when multi-sheet Excel; sits above status bar)
    this._sheetBar = document.createElement('div');
    this._sheetBar.className = 'jp-TabularDataViewer-sheetBar';
    this._sheetBar.style.display = 'none';

    // Loading overlay, absolute-positioned over the widget (see the append
    // below). Shown after a 150ms debounce so quick paginations don't flash.
    // Purely decorative: the busy state is announced through the status bar's
    // live region, so this is hidden from assistive tech rather than being a
    // live region with no text of its own.
    this._loadingOverlay = document.createElement('div');
    this._loadingOverlay.className = 'jp-TabularDataViewer-loadingOverlay';
    this._loadingOverlay.style.display = 'none';
    this._loadingOverlay.setAttribute('aria-hidden', 'true');
    const spinner = document.createElement('div');
    spinner.className = 'jp-TabularDataViewer-spinner';
    this._loadingOverlay.appendChild(spinner);

    // Append header strip, table container, sheet bar, status bar directly to widget node
    this.node.appendChild(this._headerStrip);
    this.node.appendChild(this._tableContainer);
    // The overlay belongs to the widget, not the scroll container: an
    // absolutely positioned child of an `overflow: auto` box scrolls with the
    // content, so anchored there it sat above the viewport once the user had
    // scrolled and was invisible exactly when a fetch was most likely.
    this.node.appendChild(this._loadingOverlay);
    this.node.appendChild(this._sheetBar);
    this.node.appendChild(this._statusBar);

    // Set up scroll listener for progressive loading
    let stripLeft = 0;
    this._tableContainer.addEventListener('scroll', () => {
      this._headerStrip.scrollLeft = this._tableContainer.scrollLeft;
      stripLeft = this._headerStrip.scrollLeft;
      this._onScroll();
    });
    // Focus on an off-screen filter input or info icon scrolls the strip
    this._headerStrip.addEventListener('scroll', () => {
      // The body's own write echoes back a frame late, and copying it back would cancel the body's animated scroll
      if (this._headerStrip.scrollLeft !== stripLeft) {
        this._tableContainer.scrollLeft = this._headerStrip.scrollLeft;
      }
    });
    // The strip does not scroll on its own: a wheel over the header scrolls
    // the body, as it did when the header sat inside the body's scroller
    this._headerStrip.addEventListener('wheel', (e: WheelEvent) => {
      // Ctrl+wheel and pinch are zoom; any other wheel is handled here, so the
      // browser does not read a sideways swipe as back navigation
      if (e.ctrlKey) {
        return;
      }
      e.preventDefault();
      // shortcut: a line-mode delta (Firefox mouse wheel) counts as 16px, read
      // the row height instead if header wheel steps feel off against the body
      const scale = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      this._tableContainer.scrollBy(e.deltaX * scale, e.deltaY * scale);
    });

    // Remove context-active class when clicking anywhere or dismissing context menu
    const removeHighlight = () => {
      this._tbody.classList.remove('jp-TabularDataViewer-context-menu-open');
      this._tbody.querySelectorAll('tr').forEach(r => {
        r.classList.remove('jp-TabularDataViewer-row-context-active');
      });

      // Stop observing when highlight is removed
      if (this._menuObserver) {
        this._menuObserver.disconnect();
        this._menuObserver = null;
      }
    };

    // Store cleanup function for external access
    this._cleanupHighlight = removeHighlight;

    // Initialize
    this._initialize();
  }

  /**
   * Start observing for menu removal when context menu opens
   */
  private _startMenuObserver(): void {
    // Stop any existing observer
    if (this._menuObserver) {
      this._menuObserver.disconnect();
    }

    // Create observer to watch for menu removal from DOM
    this._menuObserver = new MutationObserver(mutations => {
      for (const mutation of mutations) {
        if (mutation.type === 'childList' && mutation.removedNodes.length > 0) {
          // Check if any removed node is a Lumino menu
          for (const node of Array.from(mutation.removedNodes)) {
            if (
              node instanceof HTMLElement &&
              (node.classList.contains('lm-Menu') ||
                node.classList.contains('p-Menu'))
            ) {
              // Menu was removed, clear highlight
              if (this._cleanupHighlight) {
                this._cleanupHighlight();
              }
              return;
            }
          }
        }
      }
    });

    // Observe document body for child removals
    this._menuObserver.observe(document.body, {
      childList: true,
      subtree: false
    });
  }

  /**
   * Get cleanup function to clear highlight (for external use)
   */
  public getCleanupHighlight(): () => void {
    return this._cleanupHighlight || (() => {});
  }

  /**
   * Refresh the data view by reloading from the file
   * Preserves scroll position and current filters/sorting
   */
  public async refresh(): Promise<void> {
    // Store current scroll position
    const scrollTop = this._tableContainer.scrollTop;
    const scrollLeft = this._tableContainer.scrollLeft;

    try {
      // Reload metadata (in case file structure changed), then data with
      // current filters and sorting
      await this._loadAll();

      // Restore scroll position after a short delay to allow rendering
      setTimeout(() => {
        this._tableContainer.scrollTop = scrollTop;
        this._tableContainer.scrollLeft = scrollLeft;
      }, 100);

      console.log(`Refreshed tabular data view: ${this._filePath}`);
    } catch (error) {
      this._showError(`Failed to refresh data: ${error}`);
    }
  }

  /**
   * Show download modal dialog
   */
  public showDownloadModal(): void {
    const hasFilters = Object.keys(this._filters).length > 0;
    const modal = new DownloadModal(
      this._trans,
      (format: string) => this.downloadFilteredData(format),
      hasFilters,
      this._canExportOriginal()
    );
    this._modal = modal;
    modal.show();
  }

  /**
   * Whether "original format" can be served for this source. SQLite cannot:
   * the backend has no way to write a database back out.
   *
   * Falls back to the extension when `_sourceType` is unset, because the
   * export command is reachable from the context menu even after a failed
   * metadata load - and an empty `_sourceType` would otherwise read as
   * "not sqlite" and offer a button that always fails.
   */
  private _canExportOriginal(): boolean {
    if (this._sourceType) {
      return this._sourceType !== 'sqlite';
    }
    const lower = this._filePath.toLowerCase();
    return !SQLITE_EXTENSIONS.some(ext => lower.endsWith(ext));
  }

  /**
   * Initialize the viewer by loading metadata and initial data
   */
  private async _initialize(): Promise<void> {
    try {
      await this._loadAll();
    } catch (error) {
      this._showError(`Failed to load file: ${error}`);
    }
  }

  /**
   * Load metadata, then data, as one wait: the spinner does not blink between
   */
  private _loadAll(): Promise<void> {
    return this._wait(this._loadMetadata());
  }

  /**
   * Render the sheet bar. Visible only when the file has more than one sheet.
   * Each sheet is a button; the active one carries `jp-mod-active`.
   */
  private _renderSheetBar(): void {
    this._sheetBar.innerHTML = '';

    if (this._sheets.length <= 1) {
      this._sheetBar.style.display = 'none';
      return;
    }

    this._sheetBar.style.display = '';

    // SQLite databases expose tables here; every other source exposes sheets.
    // The distinction is carried by the bar's accessible name rather than a
    // per-tab tooltip, which would only have restated the visible label.
    // Deliberately a labelled group of buttons rather than role="tablist".
    // A tablist promises arrow-key navigation with a roving tabindex; native
    // buttons are already focusable and Enter/Space-activatable, so claiming
    // the tab pattern without implementing it would mislead assistive tech.
    const kind = this._sourceType === 'sqlite' ? 'Tables' : 'Sheets';
    this._sheetBar.setAttribute('role', 'group');
    this._sheetBar.setAttribute('aria-label', kind);

    let activeTab: HTMLButtonElement | null = null;
    for (const name of this._sheets) {
      const tab = document.createElement('button');
      tab.className = 'jp-TabularDataViewer-sheetTab';
      if (name === this._activeSheet) {
        tab.setAttribute('aria-current', 'true');
        tab.classList.add('jp-mod-active');
        activeTab = tab;
      }
      tab.textContent = name;
      tab.addEventListener('click', () => this._switchSheet(name));
      this._sheetBar.appendChild(tab);
    }

    // Rebuilding the bar resets its scrollLeft, so on a database with more
    // tables than fit (the bar is overflow-x: auto) the tab just clicked
    // would otherwise vanish off-screen.
    activeTab?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  /**
   * Switch to a different sheet. Resets all user state and reloads metadata
   * + data so the experience matches "opening a new file".
   */
  private _switchSheet(name: string): void {
    if (name === this._activeSheet) {
      return;
    }
    this._activeSheet = name;
    this._resetState();
    this._renderSheetBar();
    this._initialize();
  }

  /**
   * Reset all user-applied state (filters, sort, selection, scroll position,
   * column widths, paging cursor). Used when switching sheets.
   */
  private _resetState(): void {
    this._filters = {};
    this._sortBy = null;
    this._sortOrder = 'asc';
    this._caseInsensitive = false;
    this._useRegex = false;
    this._caseInsensitiveCheckbox.checked = false;
    this._regexCheckbox.checked = false;
    this._selectedRow = null;
    this._dialogPending = null;
    this._currentOffset = 0;
    this._data = [];
    // No rows may be requested before the metadata of the new sheet
    this._hasMore = false;
    this._reloadPending = false;
    this._totalRows = 0;
    this._unfilteredTotalRows = 0;
    this._columnWidths.clear();
    this._tbody.innerHTML = '';
    this._statusLeft.textContent = '';
    this._statusRight.textContent = '';
    this._tableContainer.scrollTop = 0;
    this._tableContainer.scrollLeft = 0;
  }

  /**
   * Load file metadata (columns, types, row count, sheets), then the rows
   */
  private async _loadMetadata(): Promise<void> {
    const body: Record<string, unknown> = { path: this._filePath };
    if (this._activeSheet) {
      body.sheet = this._activeSheet;
    }

    const sheet = this._activeSheet;
    const request = requestAPI<any>('metadata', {
      method: 'POST',
      body: JSON.stringify(body)
    });
    await request.catch(() => undefined);
    // The server answers requests out of arrival order: drop a late answer or
    // error, and request no rows for it
    if (this._activeSheet !== sheet) {
      return;
    }
    const response = await request;

    this._columns = response.columns;
    this._totalRows = response.totalRows;
    this._unfilteredTotalRows = response.totalRows;
    this._fileSize = response.fileSize || 0;
    this._sheets = response.sheets || [];
    this._sourceType = response.sourceType || '';

    // First load: pick the first sheet (if any) as active
    if (this._activeSheet === null && this._sheets.length > 0) {
      this._activeSheet = this._sheets[0];
    }

    this._renderSheetBar();
    this._renderHeaders();
    this._updateStatusLeft();
    await this._loadData(true);
  }

  /**
   * Load data from server
   */
  private async _loadData(reset = false): Promise<void> {
    if (this._loading) {
      // A filter, sort or option change made mid-fetch must not be dropped
      this._reloadPending ||= reset;
      return;
    }

    this._loading = true;

    const sheet = this._activeSheet;
    try {
      if (reset) {
        this._currentOffset = 0;
        this._data = [];
        this._tbody.innerHTML = '';
        this._selectedRow = null; // Clear row selection on reset
      }

      const dataBody: Record<string, unknown> = {
        path: this._filePath,
        offset: this._currentOffset,
        limit: this._limit,
        filters: this._filters,
        sortBy: this._sortBy,
        sortOrder: this._sortOrder,
        caseInsensitive: this._caseInsensitive,
        useRegex: this._useRegex
      };
      if (this._activeSheet) {
        dataBody.sheet = this._activeSheet;
      }
      const response = await this._wait(
        requestAPI<any>('data', {
          method: 'POST',
          body: JSON.stringify(dataBody)
        })
      );
      // The sheet changed during the request: its rows and count are not ours
      if (this._activeSheet !== sheet) {
        return;
      }

      this._data = this._data.concat(response.data);
      this._hasMore = response.hasMore;
      this._currentOffset += response.data.length;

      if (reset) {
        this._totalRows = response.totalRows;
      }

      this._renderData(response.data);
      this._updateStatusRight();
    } catch (error) {
      if (this._activeSheet !== sheet) {
        return;
      }
      // An empty left group means the file did not open: no count to show
      if (this._statusLeft.textContent) {
        this._updateStatusRight();
      }
      this._showError(`Failed to load data: ${error}`);
    } finally {
      this._loading = false;
      if (this._reloadPending) {
        this._reloadPending = false;
        void this._loadData(true);
      }
    }
  }

  /**
   * Show the spinner and "Loading..." until the request settles. Waits may
   * overlap: the last one to end removes both.
   */
  private async _wait<T>(request: Promise<T>): Promise<T> {
    this._waits += 1;
    if (this._waits === 1) {
      this._statusLoading.textContent = this._trans.__('Loading...');
      this._showLoadingOverlay();
    }
    try {
      return await request;
    } finally {
      this._waits -= 1;
      if (this._waits === 0) {
        this._hideLoadingOverlay();
        this._statusLoading.textContent = '';
      }
    }
  }

  /**
   * Show the loading overlay after a 150ms debounce. Quick paginations that
   * resolve before the timer fires don't flash the spinner.
   */
  private _showLoadingOverlay(): void {
    this._loadingTimer = window.setTimeout(() => {
      this._loadingOverlay.style.display = 'flex';
      this._loadingTimer = null;
    }, 150);
  }

  /**
   * Hide the loading overlay and cancel any pending show timer.
   */
  private _hideLoadingOverlay(): void {
    if (this._loadingTimer !== null) {
      window.clearTimeout(this._loadingTimer);
      this._loadingTimer = null;
    }
    this._loadingOverlay.style.display = 'none';
  }

  /**
   * Render table headers with filter inputs
   */
  private _renderHeaders(): void {
    this._filterRow.innerHTML = '';
    this._headerRow.innerHTML = '';

    // Add row number column header
    const rowNumFilterCell = document.createElement('th');
    rowNumFilterCell.className =
      'jp-TabularDataViewer-filterCell jp-TabularDataViewer-rowNumberCell';
    this._filterRow.appendChild(rowNumFilterCell);

    const rowNumHeaderCell = document.createElement('th');
    rowNumHeaderCell.className =
      'jp-TabularDataViewer-headerCell jp-TabularDataViewer-rowNumberCell';
    const rowNumContent = document.createElement('div');
    rowNumContent.className = 'jp-TabularDataViewer-headerContent';
    const rowNumName = document.createElement('div');
    rowNumName.className = 'jp-TabularDataViewer-columnName';
    rowNumName.textContent = '';
    rowNumContent.appendChild(rowNumName);
    rowNumHeaderCell.appendChild(rowNumContent);
    rowNumHeaderCell.style.width = '60px';
    rowNumFilterCell.style.width = '60px';
    this._headerRow.appendChild(rowNumHeaderCell);

    this._columns.forEach(col => {
      // Create filter cell
      const filterCell = document.createElement('th');
      filterCell.className = 'jp-TabularDataViewer-filterCell';

      // Create filter container to hold input and icon
      const filterContainer = document.createElement('div');
      filterContainer.className = 'jp-TabularDataViewer-filterContainer';

      const filterInput = document.createElement('input');
      filterInput.type = 'text';
      filterInput.className = 'jp-TabularDataViewer-filterInput';
      filterInput.placeholder = this._getFilterPlaceholder(col.type);
      // A narrow input truncates the placeholder; the tooltip keeps it readable
      filterInput.title = filterInput.placeholder;
      filterInput.dataset.columnName = col.name;
      filterInput.dataset.columnType = col.type;
      // A refresh rebuilds this row while the filters stay applied
      const active = this._filters[col.name];
      if (active) {
        filterInput.value =
          active.type === 'number'
            ? `${active.operator}${active.value}`
            : active.value;
      }

      filterInput.addEventListener('keyup', (e: KeyboardEvent) => {
        if (e.key === 'Enter') {
          this._applyFilter(col.name, filterInput.value, col.type);
        }
      });

      // Auto-clear filter when input is emptied (without requiring Enter)
      filterInput.addEventListener('input', () => {
        if (!filterInput.value.trim() && this._filters[col.name]) {
          // Filter input is empty but filter is still active - clear it
          delete this._filters[col.name];
          // Also clear the filter button active state if it's a multi-select filter
          const filterButton = filterInput.parentElement?.querySelector(
            '.jp-TabularDataViewer-filterButton'
          );
          if (filterButton) {
            filterButton.classList.remove(
              'jp-TabularDataViewer-filterButton-active'
            );
          }
          // Reload data without the filter
          this._loadData(true);
        }
      });

      // Create filter button with SVG icon
      const filterButton = document.createElement('button');
      filterButton.className = 'jp-TabularDataViewer-filterButton';
      filterButton.dataset.columnName = col.name;
      filterButton.title = this._trans.__('Filter by values');

      // Create SVG filter icon
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('width', '16');
      svg.setAttribute('height', '16');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('fill', 'currentColor');

      const path = document.createElementNS(
        'http://www.w3.org/2000/svg',
        'path'
      );
      path.setAttribute(
        'd',
        'M1.5 1.5A.5.5 0 0 1 2 1h12a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-.128.334L10 8.692V13.5a.5.5 0 0 1-.342.474l-3 1A.5.5 0 0 1 6 14.5V8.692L1.628 3.834A.5.5 0 0 1 1.5 3.5v-2z'
      );

      svg.appendChild(path);
      filterButton.appendChild(svg);

      // Check if this column has an active multi-select filter
      const currentFilter = this._filters[col.name];
      if (
        currentFilter &&
        currentFilter.valueList &&
        currentFilter.valueList.length > 0
      ) {
        filterButton.classList.add('jp-TabularDataViewer-filterButton-active');
      }

      filterButton.addEventListener('click', async () => {
        await this._openFilterModal(col.name, filterInput, filterButton);
      });

      filterContainer.appendChild(filterInput);
      filterContainer.appendChild(filterButton);
      filterCell.appendChild(filterContainer);
      this._filterRow.appendChild(filterCell);

      // Create header cell with column name and type
      const headerCell = document.createElement('th');
      headerCell.className = 'jp-TabularDataViewer-headerCell';
      headerCell.style.cursor = 'pointer';
      headerCell.dataset.columnName = col.name;

      // Add click handler for sorting
      headerCell.addEventListener('click', () => {
        this._toggleSort(col.name);
      });

      const headerContent = document.createElement('div');
      headerContent.className = 'jp-TabularDataViewer-headerContent';

      const nameSpan = document.createElement('div');
      nameSpan.className = 'jp-TabularDataViewer-columnName';
      nameSpan.textContent = col.name;

      // Add info icon for column statistics
      const infoIcon = document.createElement('i');
      infoIcon.className = 'jp-TabularDataViewer-infoIcon fas fa-info-circle';
      infoIcon.title = this._trans.__('Show column statistics');
      infoIcon.setAttribute('role', 'button');
      infoIcon.setAttribute(
        'aria-label',
        `Show statistics for column ${col.name}`
      );
      infoIcon.tabIndex = 0;
      infoIcon.addEventListener('click', async (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation(); // Prevent sort from triggering
        await this._showColumnStats(col.name, infoIcon);
      });
      infoIcon.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          void this._showColumnStats(col.name, infoIcon);
        }
      });
      // The icon is transparent until the header is hovered; a focused control
      // must be visible, and base.css cannot carry the affordance here.
      infoIcon.addEventListener('focus', () => {
        infoIcon.style.opacity = '1';
        infoIcon.style.color = 'var(--jp-brand-color1)';
        infoIcon.style.outline = '2px solid var(--jp-brand-color1)';
      });
      infoIcon.addEventListener('blur', () => {
        infoIcon.style.opacity = '';
        infoIcon.style.color = '';
        infoIcon.style.outline = '';
      });
      nameSpan.appendChild(infoIcon);

      const typeSpan = document.createElement('div');
      typeSpan.className = 'jp-TabularDataViewer-columnType';
      typeSpan.textContent = this._simplifyType(col.type);

      const sortIndicator = document.createElement('span');
      sortIndicator.className = 'jp-TabularDataViewer-sortIndicator';
      sortIndicator.textContent = '';

      headerContent.appendChild(nameSpan);
      headerContent.appendChild(typeSpan);
      headerCell.appendChild(headerContent);
      headerCell.appendChild(sortIndicator);

      // Add resize handle
      const resizeHandle = document.createElement('div');
      resizeHandle.className = 'jp-TabularDataViewer-resizeHandle';
      resizeHandle.addEventListener('mousedown', (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        this._startResize(col.name, e.clientX, headerCell);
      });
      // Prevent click events from triggering sort
      resizeHandle.addEventListener('click', (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
      });
      headerCell.appendChild(resizeHandle);

      // Set width - use stored width or default to 200px
      const columnWidth = this._columnWidths.get(col.name) || 200;
      if (!this._columnWidths.has(col.name)) {
        this._columnWidths.set(col.name, columnWidth);
      }
      headerCell.style.width = `${columnWidth}px`;
      filterCell.style.width = `${columnWidth}px`;

      this._headerRow.appendChild(headerCell);
    });

    // The body table takes the header's column widths through its colgroup
    this._colgroup.innerHTML = '';
    Array.from(this._headerRow.children).forEach(cell => {
      const col = document.createElement('col');
      col.style.width = (cell as HTMLElement).style.width;
      this._colgroup.appendChild(col);
    });

    // Set table width to sum of all column widths plus row number column (60px)
    const totalWidth =
      Array.from(this._columnWidths.values()).reduce((sum, w) => sum + w, 0) +
      60;
    this._headerTable.style.width = `${totalWidth}px`;
    this._table.style.width = `${totalWidth}px`;
    this._updateSortIndicators();
  }

  /**
   * Truncate text to max characters with ellipsis
   */
  private _truncateText(text: string): string {
    if (
      this._maxCellCharacters === 0 ||
      text.length <= this._maxCellCharacters
    ) {
      return text;
    }
    return text.substring(0, this._maxCellCharacters) + '...';
  }

  /**
   * Render data rows
   */
  private _renderData(rows: any[]): void {
    rows.forEach(row => {
      const tr = document.createElement('tr');
      tr.className = 'jp-TabularDataViewer-row';

      // Add row number cell using original row index from backend
      const rowNumCell = document.createElement('td');
      rowNumCell.className =
        'jp-TabularDataViewer-cell jp-TabularDataViewer-rowNumberCell';
      rowNumCell.textContent = String(row['__row_index__'] || '');
      tr.appendChild(rowNumCell);

      this._columns.forEach(col => {
        const td = document.createElement('td');
        td.className = 'jp-TabularDataViewer-cell';
        const value = row[col.name];
        const textValue =
          value !== null && value !== undefined ? String(value) : '';
        td.textContent = this._truncateText(textValue);
        tr.appendChild(td);
      });

      // Add click handler for row selection/highlighting (anywhere on row)
      tr.addEventListener('click', e => {
        e.stopPropagation();

        // If clicking the already selected row, deselect it
        if (this._selectedRow === tr) {
          tr.classList.remove('jp-TabularDataViewer-row-selected');
          this._selectedRow = null;
        } else {
          // Remove highlight from previously selected row
          if (this._selectedRow) {
            this._selectedRow.classList.remove(
              'jp-TabularDataViewer-row-selected'
            );
          }

          // Highlight the new row
          tr.classList.add('jp-TabularDataViewer-row-selected');
          this._selectedRow = tr;
        }
      });

      // Add right-click handler to store row data and maintain hover styling
      tr.addEventListener('contextmenu', e => {
        // Add class to tbody to disable hover on other rows
        this._tbody.classList.add('jp-TabularDataViewer-context-menu-open');

        // Remove context-active class from all rows
        this._tbody.querySelectorAll('tr').forEach(r => {
          r.classList.remove('jp-TabularDataViewer-row-context-active');
        });

        // Add context-active class to keep hover styling visible
        tr.classList.add('jp-TabularDataViewer-row-context-active');

        // Store row data for context menu
        this._setLastContextMenuRow(row);

        // Start observing for menu removal
        this._startMenuObserver();
      });

      this._tbody.appendChild(tr);
    });
  }

  /**
   * Start column resize
   */
  private _startResize(
    columnName: string,
    startX: number,
    headerCell: HTMLElement
  ): void {
    this._resizing = {
      columnName,
      startX,
      startWidth: headerCell.offsetWidth
    };

    // Add global mouse event listeners
    document.addEventListener('mousemove', this._doResize);
    document.addEventListener('mouseup', this._stopResize);

    // Prevent text selection during resize
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
  }

  /**
   * Handle column resize drag
   */
  private _doResize = (e: MouseEvent): void => {
    if (!this._resizing) {
      return;
    }

    const deltaX = e.clientX - this._resizing.startX;
    const newWidth = Math.max(80, this._resizing.startWidth + deltaX); // Minimum width of 80px

    // Store the new width
    this._columnWidths.set(this._resizing.columnName, newWidth);

    // Apply the new width to the column header, filter cell and body col only
    // With table-layout: fixed, this automatically applies to all cells in the column
    const columnIndex = this._columns.findIndex(
      col => col.name === this._resizing!.columnName
    );
    if (columnIndex !== -1) {
      // Add 1 to account for row number column being first cell
      const headerCell = this._headerRow.children[
        columnIndex + 1
      ] as HTMLElement;
      const filterCell = this._filterRow.children[
        columnIndex + 1
      ] as HTMLElement;
      const bodyCol = this._colgroup.children[columnIndex + 1] as HTMLElement;

      if (headerCell) {
        headerCell.style.width = `${newWidth}px`;
      }
      if (filterCell) {
        filterCell.style.width = `${newWidth}px`;
      }
      if (bodyCol) {
        bodyCol.style.width = `${newWidth}px`;
      }

      // Update table width to sum of all column widths plus row number column (60px)
      const totalWidth =
        Array.from(this._columnWidths.values()).reduce((sum, w) => sum + w, 0) +
        60;
      this._headerTable.style.width = `${totalWidth}px`;
      this._table.style.width = `${totalWidth}px`;
    }
  };

  /**
   * Stop column resize
   */
  private _stopResize = (): void => {
    if (!this._resizing) {
      return;
    }

    this._resizing = null;

    // Remove global mouse event listeners
    document.removeEventListener('mousemove', this._doResize);
    document.removeEventListener('mouseup', this._stopResize);

    // Restore user selection and cursor
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
  };

  /**
   * Apply filter to a column
   */
  private _applyFilter(
    columnName: string,
    value: string,
    columnType: string
  ): void {
    if (!value.trim()) {
      // Remove filter if empty
      delete this._filters[columnName];
    } else {
      const isNumeric = this._isNumericType(columnType);

      if (isNumeric) {
        // Parse numerical filter with operator
        const match = value.match(/^(>=|<=|>|<|=)?\s*(.+)$/);
        const numValue = match ? match[2].trim() : '';
        // The server adds no predicate for a non-number, so store no filter
        if (match && numValue && Number.isFinite(Number(numValue))) {
          this._filters[columnName] = {
            type: 'number',
            value: numValue,
            operator: match[1] || '='
          };
        } else {
          delete this._filters[columnName];
        }
      } else {
        // Text filter
        this._filters[columnName] = {
          type: 'text',
          value: value
        };
      }
    }

    // Reload data with filters
    this._loadData(true);
  }

  /**
   * Open filter modal for selecting unique values
   */
  private async _openFilterModal(
    columnName: string,
    filterInput: HTMLInputElement,
    filterButton: HTMLElement
  ): Promise<void> {
    // A repeat on the same control while its request is in flight is ignored;
    // another control replaces it, so only the latest one opens a dialog.
    if (this._dialogPending === filterButton) {
      return;
    }
    this._dialogPending = filterButton;
    try {
      // Fetch unique values for this column with the limit from settings
      const uniqueValues = await this._wait(
        fetchUniqueValues(
          this._filePath,
          columnName,
          this._maxUniqueValues,
          this._activeSheet
        )
      );
      if (this._dialogPending !== filterButton) {
        return;
      }

      // Get current filter values if any
      const currentFilter = this._filters[columnName];
      const currentValueList = currentFilter?.valueList || [];

      // Create and show modal
      const modal = new FilterModal(
        this._trans,
        columnName,
        uniqueValues,
        currentValueList,
        (selectedValues: string[] | null) => {
          // Apply the filter when OK is clicked
          if (selectedValues && selectedValues.length > 0) {
            // Enable regex checkbox
            this._useRegex = true;
            this._regexCheckbox.checked = true;

            // Create regex pattern: (value1|value2|value3)
            // Escape special regex characters in values
            const escapedValues = selectedValues.map(v =>
              v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            );
            const regexPattern = `^(${escapedValues.join('|')})$`;

            // Update filter input
            filterInput.value = regexPattern;

            // Store filter with value list
            this._filters[columnName] = {
              type: 'text',
              value: regexPattern,
              valueList: selectedValues
            };

            // Mark button as active
            filterButton.classList.add(
              'jp-TabularDataViewer-filterButton-active'
            );

            // Reload data with filters
            this._loadData(true);
          } else {
            // Clear filter
            filterInput.value = '';
            delete this._filters[columnName];

            // Mark button as inactive
            filterButton.classList.remove(
              'jp-TabularDataViewer-filterButton-active'
            );

            // Reload data
            this._loadData(true);
          }
        }
      );

      this._modal = modal;
      modal.show();
    } catch (error) {
      if (this._dialogPending !== filterButton) {
        return;
      }
      console.error('Failed to open filter modal:', error);
      this._showError(`Failed to load unique values: ${error}`);
    } finally {
      if (this._dialogPending === filterButton) {
        this._dialogPending = null;
      }
    }
  }

  /**
   * Simplify type names for display
   */
  private _simplifyType(type: string): string {
    const lowerType = type.toLowerCase();

    // Date types
    if (lowerType.includes('date32') || lowerType.includes('date64')) {
      return 'date';
    }

    // Timestamp/datetime types
    if (lowerType.includes('timestamp')) {
      return 'datetime';
    }

    // Integer types
    if (lowerType.match(/^u?int(8|16|32|64)$/)) {
      return 'int';
    }

    // Float types
    if (lowerType.match(/^(float|double)(16|32|64)?$/)) {
      return 'float';
    }

    // Decimal types
    if (lowerType.includes('decimal')) {
      return 'decimal';
    }

    // Boolean
    if (lowerType === 'bool') {
      return 'boolean';
    }

    // String types
    if (
      lowerType === 'string' ||
      lowerType === 'utf8' ||
      lowerType === 'large_string' ||
      lowerType === 'large_utf8'
    ) {
      return 'string';
    }

    // Binary types
    if (lowerType === 'binary' || lowerType === 'large_binary') {
      return 'binary';
    }

    // List types
    if (lowerType.startsWith('list')) {
      return 'list';
    }

    // Struct types
    if (lowerType.startsWith('struct')) {
      return 'struct';
    }

    // Default: return as-is
    return type;
  }

  /**
   * Check if column type is numeric
   */
  private _isNumericType(type: string): boolean {
    const numericTypes = [
      'int',
      'float',
      'double',
      'decimal',
      'int8',
      'int16',
      'int32',
      'int64',
      'uint8',
      'uint16',
      'uint32',
      'uint64'
    ];
    return numericTypes.some(t => type.toLowerCase().includes(t));
  }

  /**
   * Get filter placeholder based on column type
   */
  private _getFilterPlaceholder(type: string): string {
    if (this._isNumericType(type)) {
      return '=, >, <, >=, <=';
    }
    return 'text or regex...';
  }

  /**
   * Handle scroll event for progressive loading
   */
  private _onScroll(): void {
    const container = this._tableContainer;
    const scrollPosition = container.scrollTop + container.clientHeight;
    const scrollHeight = container.scrollHeight;

    // Load more when scrolled to within 200px of bottom
    if (
      scrollPosition >= scrollHeight - 200 &&
      this._hasMore &&
      !this._loading
    ) {
      this._loadData(false);
    }
  }

  /**
   * Toggle sort on a column
   */
  private _toggleSort(columnName: string): void {
    if (this._sortBy === columnName) {
      // Cycle through: asc -> desc -> off
      if (this._sortOrder === 'asc') {
        this._sortOrder = 'desc';
      } else if (this._sortOrder === 'desc') {
        // Turn off sorting
        this._sortBy = null;
        this._sortOrder = 'asc';
      }
    } else {
      // Sort by new column (ascending)
      this._sortBy = columnName;
      this._sortOrder = 'asc';
    }

    this._updateSortIndicators();
    this._loadData(true);
  }

  /**
   * Show column statistics modal
   */
  private async _showColumnStats(
    columnName: string,
    infoIcon: HTMLElement
  ): Promise<void> {
    // A repeat on the same control while its request is in flight is ignored;
    // another control replaces it, so only the latest one opens a dialog.
    if (this._dialogPending === infoIcon) {
      return;
    }
    this._dialogPending = infoIcon;
    try {
      const [stats, uniqueValues] = await this._wait(
        Promise.all([
          fetchColumnStats(this._filePath, columnName, this._activeSheet),
          fetchUniqueValues(
            this._filePath,
            columnName,
            this._maxUniqueValues,
            this._activeSheet
          )
        ])
      );
      if (this._dialogPending !== infoIcon) {
        return;
      }
      const modal = new ColumnStatsModal(this._trans, stats, uniqueValues);
      this._modal = modal;
      modal.show();
    } catch (error) {
      if (this._dialogPending !== infoIcon) {
        return;
      }
      console.error('Failed to load column statistics:', error);
      // Could show an error message to user
      alert(`Failed to load statistics for column "${columnName}": ${error}`);
    } finally {
      if (this._dialogPending === infoIcon) {
        this._dialogPending = null;
      }
    }
  }

  /**
   * Update sort indicators in column headers
   */
  private _updateSortIndicators(): void {
    const headers = this._headerRow.querySelectorAll('th');
    headers.forEach(header => {
      const columnName = header.dataset.columnName;
      const indicator = header.querySelector(
        '.jp-TabularDataViewer-sortIndicator'
      ) as HTMLElement;

      // Skip if no indicator (e.g., row number column)
      if (!indicator) {
        return;
      }

      if (columnName === this._sortBy) {
        indicator.textContent = this._sortOrder === 'asc' ? ' ▲' : ' ▼';
      } else {
        indicator.textContent = '';
      }
    });
  }

  /**
   * Clear all filters
   */
  private _clearFilters(): void {
    this._filters = {};

    // Clear filter inputs
    const filterInputs = this._filterRow.querySelectorAll('input');
    filterInputs.forEach(input => {
      (input as HTMLInputElement).value = '';
    });

    this._loadData(true);
  }

  /**
   * Format file size to human-readable string
   */
  private _formatFileSize(bytes: number): string {
    if (bytes === 0) {
      return '0 B';
    }
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }

  /**
   * Update the left side of the status bar: datasource type prefix + file
   * stats (always show unfiltered total)
   */
  private _updateStatusLeft(): void {
    const numColumns = this._columns.length;
    const fileSize = this._formatFileSize(this._fileSize);
    const stats = `${numColumns} columns • ${this._unfilteredTotalRows} rows • ${fileSize}`;

    this._statusLeft.textContent = '';
    const label = SOURCE_LABELS[this._sourceType];
    if (label) {
      const typeSpan = document.createElement('span');
      typeSpan.className = 'jp-TabularDataViewer-sourceType';
      typeSpan.textContent = label;
      this._statusLeft.appendChild(typeSpan);
      this._statusLeft.appendChild(document.createTextNode(' • '));
    }
    this._statusLeft.appendChild(document.createTextNode(stats));
  }

  /**
   * Update the right side of the status bar: showing info, export and clear
   * filters links. Not called on metadata alone, which has no rows to count.
   */
  private _updateStatusRight(): void {
    const filterCount = Object.keys(this._filters).length;
    let rightText = `Showing ${this._data.length} of ${this._totalRows} rows`;

    if (filterCount > 0) {
      rightText += ` (${filterCount} filter${filterCount > 1 ? 's' : ''} active)`;
    }

    this._statusRight.innerHTML = rightText;

    // Export link (always available; opens export popup)
    const exportLink = document.createElement('a');
    exportLink.href = '#';
    exportLink.className = 'jp-TabularDataViewer-exportLink';
    exportLink.textContent = this._trans.__('Export');
    exportLink.title = this._trans.__('Export the current view');
    exportLink.addEventListener('click', e => {
      e.preventDefault();
      this.showDownloadModal();
    });
    this._statusRight.appendChild(document.createTextNode(' • '));
    this._statusRight.appendChild(exportLink);

    if (filterCount > 0) {
      const clearLink = document.createElement('a');
      clearLink.href = '#';
      clearLink.className = 'jp-TabularDataViewer-clearFilters';
      clearLink.textContent = this._trans.__('Clear filters');
      clearLink.addEventListener('click', e => {
        e.preventDefault();
        this._clearFilters();
      });

      this._statusRight.appendChild(document.createTextNode(' • '));
      this._statusRight.appendChild(clearLink);
    }
  }

  /**
   * Show error message
   */
  private _showError(message: string): void {
    this._tbody.innerHTML = '';
    this._selectedRow = null; // Clear row selection on error
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = this._columns.length || 1;
    td.className = 'jp-TabularDataViewer-error';
    td.textContent = message;
    tr.appendChild(td);
    this._tbody.appendChild(tr);
  }

  /**
   * Download filtered and sorted data
   * @param format - Download format: 'original', 'xlsx', or 'csv'
   */
  public async downloadFilteredData(
    format: string = 'original'
  ): Promise<void> {
    try {
      // Build download URL with current filters and sorting
      const params = new URLSearchParams();
      params.append('path', this._filePath);
      params.append('format', format);

      // Active sheet (multi-sheet Excel only)
      if (this._activeSheet) {
        params.append('sheet', this._activeSheet);
      }

      // Add filters
      if (Object.keys(this._filters).length > 0) {
        params.append('filters', JSON.stringify(this._filters));
      }

      // Add sorting
      if (this._sortBy) {
        params.append('sortBy', this._sortBy);
        params.append('sortOrder', this._sortOrder);
      }

      // Add filter options
      params.append('caseInsensitive', String(this._caseInsensitive));
      params.append('useRegex', String(this._useRegex));

      // Use URLExt to construct proper URL
      const settings = ServerConnection.makeSettings();
      const downloadUrl =
        URLExt.join(
          settings.baseUrl,
          'jupyterlab-tabular-data-viewer-extension',
          'download'
        ) +
        '?' +
        params.toString();

      // Create temporary link and trigger download
      const link = document.createElement('a');
      link.href = downloadUrl;
      link.download = ''; // Browser will use filename from Content-Disposition header
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch (error) {
      console.error('Failed to download filtered data:', error);
      alert(`Failed to download data: ${error}`);
    }
  }

  /**
   * Dispose of the widget
   */
  dispose(): void {
    // Clean up menu observer
    if (this._menuObserver) {
      this._menuObserver.disconnect();
      this._menuObserver = null;
    }

    this._dialogPending = null;
    this._modal?.dispose();

    // Clean up resize event listeners if still active
    if (this._resizing) {
      document.removeEventListener('mousemove', this._doResize);
      document.removeEventListener('mouseup', this._stopResize);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    }

    super.dispose();
  }
}
