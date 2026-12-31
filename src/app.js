/**
 * BURRACO - TOURNAMENT MANAGER
 * UI Controller & Reactive View Manager
 */

(function initDevLogCapture() {
  if (typeof window === 'undefined' || window.__burracoLogs) return;
  const logs = [];
  window.__burracoLogs = logs;
  const pushLog = (level, args) => {
    const d = new Date();
    const ts = [d.getHours(), d.getMinutes(), d.getSeconds()]
      .map(n => String(n).padStart(2, '0')).join(':');
    const text = Array.from(args).map(a => {
      if (a instanceof Error) return a.stack || a.message;
      if (typeof a === 'object' && a !== null) {
        try { return JSON.stringify(a); } catch { return String(a); }
      }
      return String(a);
    }).join(' ');
    logs.push(`[${ts}] [JS/${level}] ${text}`);
    if (logs.length > 300) logs.shift();
  };
  ['log', 'info', 'warn', 'error'].forEach((method) => {
    const orig = console[method];
    const level = method === 'warn' ? 'WARN' : (method === 'error' ? 'ERR' : 'INFO');
    console[method] = function (...args) {
      pushLog(level, args);
      if (orig) return orig.apply(console, args);
    };
  });
  window.addEventListener('error', (e) => {
    pushLog('ERR', [e.message || 'Uncaught error', e.filename ? `${e.filename}:${e.lineno}` : '']);
  });
  window.addEventListener('unhandledrejection', (e) => {
    pushLog('ERR', ['Unhandled promise rejection:', e.reason]);
  });
})();

class BurracoApp {
  constructor() {
    this.state = BurracoStorage.loadState();
    this._suppressedAutoBye = new Set();
    this._initialStateReady = false;
    this._userHasInteracted = false;
    this._pendingUpdate = null;
    this._awaitingSwReload = false;
    this._swReloading = false;
    this.initDOMElements();
    this.initFontZoom();
    this.initNetworkStatus();
    this.initUpdateManager();
    this.bindEvents();
    this.render();

    // Helper per caricare lo stato salvato su disco da Python/PyWebView
    let pythonLoaded = false;
    const markInitialReady = () => {
      this._initialStateReady = true;
      this.processPendingUpdate();
    };
    const loadFromPython = () => {
      if (pythonLoaded) return;
      if (window.pywebview && window.pywebview.api && window.pywebview.api.load_tournament_data) {
        pythonLoaded = true;
        const prevLocal = this.state;
        window.pywebview.api.load_tournament_data().then(diskData => {
          if (diskData) {
            const parsedState = BurracoStorage.parseLoadedData(diskData);
            if (parsedState) {
              if (prevLocal && prevLocal.currentGiornataKey === parsedState.currentGiornataKey) {
                if (prevLocal.currentTab) parsedState.currentTab = prevLocal.currentTab;
                if (typeof prevLocal.activeRoundIndex === 'number') parsedState.activeRoundIndex = prevLocal.activeRoundIndex;
                if (prevLocal.unlockedRounds) parsedState.unlockedRounds = prevLocal.unlockedRounds;
                if (prevLocal.acknowledgedInvalidRounds) parsedState.acknowledgedInvalidRounds = prevLocal.acknowledgedInvalidRounds;
              }
              this.state = parsedState;
              this.applyConfig();
              this.syncSettingsUI();
              this.render();
            }
          }
          this.checkInitialConfigPrompt();
          markInitialReady();
        }).catch(err => {
          console.error('Errore lettura statistiche_tornei.json da Python:', err);
          this.checkInitialConfigPrompt();
          markInitialReady();
        });
      }
    };

    const isDesktopEnvironment = typeof window !== 'undefined' && Boolean(
      (window.pywebview && window.pywebview.api) ||
      (window.chrome && window.chrome.webview) ||
      window.__PYWEBVIEW__
    );

    if (window.pywebview && window.pywebview.api) {
      loadFromPython();
    } else if (isDesktopEnvironment) {
      window.addEventListener('pywebviewready', loadFromPython);
      setTimeout(() => {
        if (!pythonLoaded && window.pywebview && window.pywebview.api) {
          loadFromPython();
        }
      }, 500);
    } else {
      // Browser Web / PWA standard
      setTimeout(() => {
        if (!pythonLoaded) {
          this.checkInitialConfigPrompt();
          markInitialReady();
        }
      }, 100);
    }
  }

  // ==========================================
  // UNIFIED UPDATE MANAGER (PWA + DESKTOP)
  // ==========================================
  initUpdateManager() {
    const markInteracted = (e) => {
      if (e && e.target && e.target.closest && e.target.closest('#btn-app-update')) {
        return;
      }
      this._userHasInteracted = true;
    };
    document.addEventListener('pointerdown', markInteracted, { capture: true, passive: true });
    document.addEventListener('keydown', markInteracted, { capture: true, passive: true });
    document.addEventListener('input', markInteracted, { capture: true, passive: true });

    window.onAppUpdateAvailable = (newVersion) => {
      this.handleUpdateAvailable('desktop', newVersion);
    };

    if (
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      (window.location.protocol === 'http:' || window.location.protocol === 'https:')
    ) {
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (this._awaitingSwReload && !this._swReloading) {
          this._swReloading = true;
          window.location.reload();
        }
      });

      const attachSwMonitor = (reg) => {
        if (!reg) return;
        if (reg.waiting) {
          this.handleUpdateAvailable('pwa', null);
        }
        reg.addEventListener('updatefound', () => {
          const newWorker = reg.installing;
          if (!newWorker) return;
          newWorker.addEventListener('statechange', () => {
            if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
              this.handleUpdateAvailable('pwa', null);
            }
          });
        });
      };

      navigator.serviceWorker.getRegistration().then((reg) => {
        if (reg) {
          attachSwMonitor(reg);
        } else {
          navigator.serviceWorker.ready.then(attachSwMonitor).catch(() => {});
        }
      }).catch(() => {});
    }
  }

  canAutoReloadAtStartup() {
    if (!this._initialStateReady) return false;
    if (this._userHasInteracted) return false;
    if (document.querySelector('.modal-backdrop.active')) return false;
    const validPairs = (this.state.pairs || []).filter(p => p && p.name && p.name.trim() !== '');
    if (validPairs.length > 0) return false;
    if (this.state.registrationConfirmed) return false;
    if (this.hasAnyScores()) return false;
    return true;
  }

  handleUpdateAvailable(source, version) {
    this._pendingUpdate = { source, version: version || null };
    if (!this._initialStateReady) {
      return;
    }
    this.processPendingUpdate();
  }

  processPendingUpdate() {
    if (!this._pendingUpdate) return;
    if (this.canAutoReloadAtStartup()) {
      this.applyPendingUpdate();
      return;
    }
    const btn = document.getElementById('btn-app-update');
    if (btn) {
      btn.style.display = 'inline-flex';
    }
  }

  async applyPendingUpdate() {
    if (!this._pendingUpdate) return;
    const activeEl = document.activeElement;
    if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')) {
      activeEl.blur();
    }

    await BurracoStorage.flushState(this.state);

    if (this._pendingUpdate.source === 'pwa') {
      try {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg && reg.waiting) {
          this._awaitingSwReload = true;
          reg.waiting.postMessage({ type: 'SKIP_WAITING' });
          return;
        }
      } catch (e) {
        console.warn('Errore attivazione Service Worker:', e);
      }
      window.location.reload();
    } else if (this._pendingUpdate.source === 'desktop') {
      if (window.pywebview && window.pywebview.api && window.pywebview.api.apply_live_update) {
        try {
          const res = await window.pywebview.api.apply_live_update();
          if (res && res.success === false) {
            this.showFeedbackModal({
              title: 'Aggiornamento Non Riuscito',
              message: res.error || 'Impossibile caricare la nuova versione locale.',
              icon: '⚠️'
            });
          }
        } catch (err) {
          this.showFeedbackModal({
            title: 'Aggiornamento Non Riuscito',
            message: 'Errore durante il caricamento della nuova versione.',
            icon: '⚠️'
          });
        }
      } else {
        window.location.reload();
      }
    }
  }

  // ==========================================
  // STATE PERSISTENCE HELPERS
  // ==========================================
  saveState() {
    BurracoStorage.saveState(this.state);
  }

  getRankedPairs() {
    return BurracoEngine.getRankedPairs(this.state.pairs, this.state.roundsCount);
  }

  // ==========================================
  // FONT ZOOM & ACCESSIBILITY CONTROLS
  // ==========================================
  initFontZoom() {
    this.zoomLevels = [0.9, 1.0, 1.12, 1.25];
    this.currentZoomIndex = 2; // Default 1.12 (A+)
    try {
      const saved = localStorage.getItem('burraco_zoom_index');
      if (saved !== null) {
        const parsed = parseInt(saved, 10);
        if (!isNaN(parsed) && parsed >= 0 && parsed < this.zoomLevels.length) {
          this.currentZoomIndex = parsed;
        }
      }
    } catch (e) {}

    this.applyFontZoom();

    this.btnFontDecrease?.addEventListener('click', () => {
      if (this.currentZoomIndex > 0) {
        this.currentZoomIndex--;
        this.applyFontZoom();
      }
    });

    this.btnFontIncrease?.addEventListener('click', () => {
      if (this.currentZoomIndex < this.zoomLevels.length - 1) {
        this.currentZoomIndex++;
        this.applyFontZoom();
      }
    });

    this.fontZoomDisplay?.addEventListener('click', () => {
      this.currentZoomIndex = 2; // Ripristina al default A+ (112%)
      this.applyFontZoom();
    });
  }

  applyFontZoom() {
    if (!this.zoomLevels) this.zoomLevels = [0.9, 1.0, 1.12, 1.25];
    const scale = this.zoomLevels[this.currentZoomIndex] || 1.12;
    document.documentElement.style.setProperty('--app-zoom', scale);
    const main = document.querySelector('.app-main');
    if (main) main.style.zoom = scale;
    document.querySelectorAll('.modal-dialog').forEach(modal => {
      modal.style.zoom = scale;
    });

    if (this.btnFontDecrease) this.btnFontDecrease.disabled = (this.currentZoomIndex === 0);
    if (this.btnFontIncrease) this.btnFontIncrease.disabled = (this.currentZoomIndex === this.zoomLevels.length - 1);

    if (this.fontZoomDisplay) {
      if (scale === 1.12) {
        this.fontZoomDisplay.textContent = 'A+';
        this.fontZoomDisplay.style.color = '#60A5FA';
        this.fontZoomDisplay.title = 'Dimensione A+ (112% - Predefinita)';
      } else if (scale === 1.0) {
        this.fontZoomDisplay.textContent = 'A';
        this.fontZoomDisplay.style.color = '#94A3B8';
        this.fontZoomDisplay.title = 'Dimensione 100% (clicca per ripristinare A+)';
      } else if (scale >= 1.25) {
        this.fontZoomDisplay.textContent = 'A++';
        this.fontZoomDisplay.style.color = '#3B82F6';
        this.fontZoomDisplay.title = `Dimensione ${Math.round(scale * 100)}% (clicca per ripristinare A+)`;
      } else {
        this.fontZoomDisplay.textContent = 'A−';
        this.fontZoomDisplay.style.color = '#F59E0B';
        this.fontZoomDisplay.title = `Dimensione ${Math.round(scale * 100)}% (clicca per ripristinare A+)`;
      }
    }

    try {
      localStorage.setItem('burraco_zoom_index', String(this.currentZoomIndex));
    } catch (e) {}
  }

  // ==========================================
  // NETWORK STATUS & AUTO-UPDATE INDICATOR
  // ==========================================
  initNetworkStatus() {
    this.networkDot = document.getElementById('settings-network-dot');
    this.networkStatus = document.getElementById('settings-network-status');

    const updateStatus = () => {
      const isOnline = (typeof navigator !== 'undefined' && navigator.onLine !== false);
      if (this.networkDot) {
        this.networkDot.style.backgroundColor = isOnline ? '#10b981' : '#ef4444';
        this.networkDot.title = isOnline ? 'Online (connesso a internet)' : 'Offline (modalità locale attiva)';
      }
      if (this.networkStatus) {
        this.networkStatus.textContent = isOnline ? '' : '(Offline)';
        this.networkStatus.style.color = isOnline ? '#10b981' : '#ef4444';
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        updateStatus();
        if ('serviceWorker' in navigator) {
          navigator.serviceWorker.ready.then(reg => {
            if (reg && reg.update) reg.update();
          }).catch(() => {});
        }
      });

      window.addEventListener('offline', () => {
        updateStatus();
      });
    }

    updateStatus();
  }

  // ==========================================
  // DOM ELEMENT SELECTION
  // ==========================================
  initDOMElements() {
    // Title & Accessibility
    this.titleInput = document.getElementById('tournament-title-input');
    this.podiumTitle = document.getElementById('podium-tournament-title');
    this.printTitle = document.getElementById('print-title');
    this.printDate = document.getElementById('print-date');
    this.btnFontDecrease = document.getElementById('btn-font-decrease');
    this.btnFontIncrease = document.getElementById('btn-font-increase');
    this.fontZoomDisplay = document.getElementById('font-zoom-display');

    // Navigation Tabs
    this.tabsNav = document.getElementById('tabs-nav');
    this.roundTabsContainer = document.getElementById('round-tabs-container');
    this.viewPanels = {
      initial: document.getElementById('view-initial'),
      round: document.getElementById('view-round'),
      master: document.getElementById('view-master'),
      podium: document.getElementById('view-podium')
    };

    // Tables
    this.initialTable = document.getElementById('initial-table');
    this.initialTableBody = document.getElementById('initial-table-body');
    this.initialSearchInput = document.getElementById('initial-search-input');
    this.masterTable = document.getElementById('master-table');
    this.masterTableHeadRow = document.getElementById('master-table-head-row');
    this.masterTableBody = document.getElementById('master-table-body');
    this.roundTable = document.getElementById('round-table');
    this.roundTableBody = document.getElementById('round-table-body');
    this.roundViewTitle = document.getElementById('round-view-title');
    this.roundTitleCheck = document.getElementById('round-title-check');
    this.currentRoundBadge = document.getElementById('current-round-badge');
    this.btnPrevRound = document.getElementById('btn-prev-round');
    this.btnNextRound = document.getElementById('btn-next-round');
    this.btnToggleRegistrationLock = document.getElementById('btn-toggle-registration-lock');
    this.roundTableContainer = document.getElementById('round-table-container');
    this.roundProtectiveOverlay = document.getElementById('round-protective-overlay');
    this.btnUnlockRoundScores = document.getElementById('btn-unlock-round-scores');
    this.btnAddPairRow = document.getElementById('btn-add-pair-row') || document.getElementById('btn-add-pair');

    // Toolbar / Stats
    this.initialSearchInput = document.getElementById('initial-search-input');
    this.roundSearchInput = document.getElementById('round-search-input');
    this.masterSearchInput = document.getElementById('master-search-input') || document.getElementById('search-input');
    this.searchInput = this.masterSearchInput;
    this.statTotalPairs = document.getElementById('stat-total-pairs');
    this.statCurrentRound = document.getElementById('stat-current-round');
    this.badgeGiornata = document.getElementById('badge-giornata');

    // Modals
    this.modalSettings = document.getElementById('modal-settings');
    this.modalAddPair = document.getElementById('modal-add-pair');
    this.modalEditPair = document.getElementById('modal-edit-pair');
    this.modalLottery = document.getElementById('modal-lottery');
    this.modalConfirmDelete = document.getElementById('modal-confirm-delete');
    this.modalConfirmClear = document.getElementById('modal-confirm-clear');
    this.modalConfirmAction = document.getElementById('modal-confirm-action');
    this.modalNewTournament = document.getElementById('modal-new-tournament');
    this.modalExportImage = document.getElementById('modal-export-image');
    this.modalCustomConfig = document.getElementById('modal-custom-config');
    this.modalSelectEvening = document.getElementById('modal-select-evening');
    this.modalConfirmLoadEvening = document.getElementById('modal-confirm-load-evening');
    this.modalSaveCustomLocation = document.getElementById('modal-save-custom-location');
    this.modalEditDate = document.getElementById('modal-edit-date');
    this.inputEditDate = document.getElementById('input-edit-date');
    this.modalPrizepoolInfo = document.getElementById('modal-prizepool-info');
    this.modalDevLogs = document.getElementById('modal-dev-logs');
    this.modalFeedback = document.getElementById('modal-feedback');
    this.pendingLoadEveningKey = null;

    // Form inputs & export preview elements
    this.exportPreviewImg = document.getElementById('export-preview-img');
    this.exportModalFilename = document.getElementById('export-modal-filename');
    this.exportStatusTitle = document.getElementById('export-status-title');
    this.exportStatusDesc = document.getElementById('export-status-desc');
    this.instructionClipboard = document.getElementById('instruction-clipboard');
    this.instructionDownload = document.getElementById('instruction-download');
    this.instructionIos = document.getElementById('instruction-ios');
    this.btnCopyImageAgain = document.getElementById('btn-copy-image-again');
    this.btnShareImage = document.getElementById('btn-share-image');
    this.currentExportBlob = null;
    this.currentExportBlobUrl = null;
    this.currentExportFileName = null;
    this.inputPairName = document.getElementById('input-pair-name');
    this.inputLotNumber = document.getElementById('input-lot-number');
    this.inputEditPairName = document.getElementById('edit-pair-name');
    this.inputEditLotNumber = document.getElementById('edit-lot-number');
    this.editPairId = document.getElementById('edit-pair-id');
    this.btnConfirmDelete = document.getElementById('btn-confirm-delete');
    this.btnConfirmClear = document.getElementById('btn-confirm-clear');
    this.pendingDeletePairId = null;

    this.toggleLottery = document.getElementById('setting-toggle-lottery') || document.getElementById('setting-lottery');
    this.toggleAdvanced = document.getElementById('setting-toggle-advanced');
    this.togglePodium = document.getElementById('setting-toggle-podium') || document.getElementById('setting-podium');
    this.togglePrizepool = document.getElementById('setting-toggle-prizepool');
    this.toggleBye = document.getElementById('setting-toggle-bye');
    this.thRoundBye = document.getElementById('th-round-bye');
    this.settingEntryFee = document.getElementById('setting-entry-fee');
    this.settingPrizeRounding = document.getElementById('setting-prize-rounding');
    this.settingPrizePcts = [
      document.getElementById('setting-prize-pct-1'),
      document.getElementById('setting-prize-pct-2'),
      document.getElementById('setting-prize-pct-3'),
      document.getElementById('setting-prize-pct-4'),
      document.getElementById('setting-prize-pct-5')
    ];
    this.prizePctBadge = document.getElementById('prize-pct-total-badge');
    this.prizePctHint = document.getElementById('prize-pct-hint');
    this._prizeHintTimer = null;
    this.settingRoundsCount = document.getElementById('setting-rounds-count');
    this.settingByePoints = document.getElementById('setting-bye-points');
    this.settingByeMatchPoints = document.getElementById('setting-bye-match-points');
    this.roundVpCheckBanner = document.getElementById('round-vp-check-banner');
    this.roundVpCheckIcon = document.getElementById('round-vp-check-icon');
    this.roundVpCheckMessage = document.getElementById('round-vp-check-message');
    this.btnLotteryToolbar = document.getElementById('btn-open-lottery');
    this.tabBtnPodium = document.getElementById('tab-btn-podium');
    this.btnOpenNewTournament = document.getElementById('btn-open-new-tournament');

    // Header action buttons
    this.btnPrizepoolInfo = document.getElementById('btn-prizepool-info');
    this.btnPrint = document.getElementById('btn-print');
    this.btnOpenSettings = document.getElementById('btn-open-settings');

    // Initialize inputs with current state values
    if (this.titleInput) this.titleInput.value = this.state.title;
    this.applyConfig();
    this.syncSettingsUI();
  }

  applyConfig() {
    const cfg = typeof window !== 'undefined' && window.BURRACO_CONFIG ? window.BURRACO_CONFIG : null;
    if (!cfg) return;

    if (this.state && this.state.config) {
      if (this.state.config.appTitle) cfg.appTitle = this.state.config.appTitle;
      if (this.state.config.directoryName) {
        if (!cfg.storage) cfg.storage = {};
        cfg.storage.directoryName = this.state.config.directoryName;
        cfg.saveDirectory = this.state.config.directoryName;
      }
    }

    if (cfg.appTitle) {
      document.title = cfg.appTitle;
      const brandEl = document.getElementById('brand-title');
      if (brandEl) {
        brandEl.textContent = cfg.appTitle;
      }
      this.state.title = cfg.appTitle;
      if (this.podiumTitle) {
        this.podiumTitle.textContent = cfg.appTitle;
      }
      if (this.printTitle) {
        this.printTitle.textContent = cfg.appTitle;
      }
      if (this.titleInput) {
        this.titleInput.value = cfg.appTitle;
      }
    }

    if (cfg.labels) {
      const tabInitial = document.getElementById('tab-btn-initial');
      if (tabInitial && cfg.labels.playersTab) {
        tabInitial.innerHTML = `<span class="tab-icon">📋</span> ${BurracoUtils.escapeHtml(cfg.labels.playersTab)}`;
      }
      const initialH2 = document.querySelector('#view-initial .card-header h2');
      if (initialH2 && cfg.labels.playersTab) {
        initialH2.textContent = cfg.labels.playersTab;
      }
      const tabMaster = document.getElementById('tab-btn-master');
      if (tabMaster && cfg.labels.masterTab) {
        tabMaster.innerHTML = `<span class="tab-icon">🏆</span> ${BurracoUtils.escapeHtml(cfg.labels.masterTab)}`;
      }
      const masterH2 = document.querySelector('#view-master .card-header h2');
      if (masterH2 && cfg.labels.masterTab) {
        masterH2.textContent = cfg.labels.masterTab;
      }
      const tabPodium = document.getElementById('tab-btn-podium');
      if (tabPodium && cfg.labels.podiumTab) {
        tabPodium.innerHTML = `<span class="tab-icon">🥇</span> ${BurracoUtils.escapeHtml(cfg.labels.podiumTab)}`;
      }
      const btnNew = document.getElementById('btn-open-new-tournament');
      if (btnNew && cfg.labels.newEveningBtn) {
        btnNew.innerHTML = `<span class="btn-icon">✨</span> ${BurracoUtils.escapeHtml(cfg.labels.newEveningBtn)}`;
      }
    }

    if (cfg.version) {
      const verEl = document.getElementById('app-version-text');
      if (verEl) verEl.textContent = `v${cfg.version}`;
    }
  }

  checkInitialConfigPrompt() {
    if (this._initialConfigChecked) return;
    this._initialConfigChecked = true;

    // Se non è presente una configurazione salvata nello storage (localStorage o file), mostra la modale di personalizzazione
    if (!BurracoStorage.hasStoredConfig(this.state)) {
      this.openModal('modalCustomConfig');
    }
  }

  isByeActive() {
    const validPairs = (this.state.pairs || []).filter(p => p.name && p.name.trim() !== '');
    const isOdd = (validPairs.length % 2 !== 0 && validPairs.length > 0);
    if (this.state.settings && this.state.settings.showByeManual) {
      return !!this.state.settings.showBye;
    }
    return isOdd;
  }

  syncSettingsUI() {
    if (this.titleInput) this.titleInput.value = this.state.title;
    if (this.toggleLottery) this.toggleLottery.checked = !!this.state.settings.showExtraction;
    if (this.togglePodium) this.togglePodium.checked = !!this.state.settings.showPodium;

    const cfgPrize = (typeof BURRACO_CONFIG !== 'undefined' && BURRACO_CONFIG.prizepool) || {};
    if (this.togglePrizepool) {
      const isPrizeVisible = (this.state.settings.showPrizepool !== undefined)
        ? !!this.state.settings.showPrizepool
        : (cfgPrize.showColumn === true);
      this.togglePrizepool.checked = isPrizeVisible;
    }

    if (this.toggleBye) {
      this.toggleBye.checked = this.isByeActive();
    }

    const curFee = (this.state.settings.entryFeePerPlayer !== undefined)
      ? this.state.settings.entryFeePerPlayer
      : (cfgPrize.entryFeePerPlayer !== undefined ? cfgPrize.entryFeePerPlayer : 2);
    if (this.settingEntryFee) this.settingEntryFee.value = curFee;

    const curRounding = (this.state.settings.prizeRoundingStep !== undefined)
      ? Number(this.state.settings.prizeRoundingStep)
      : (cfgPrize.roundingStep !== undefined ? Number(cfgPrize.roundingStep) : 1);
    if (this.settingPrizeRounding) this.settingPrizeRounding.value = curRounding === 0.5 ? '0.5' : '1';

    const curPcts = this.state.settings.prizePercentages || cfgPrize.percentages || [50, 30, 20, 0, 0];
    this.settingPrizePcts?.forEach((inp, idx) => {
      if (inp) inp.value = (curPcts[idx] !== undefined && curPcts[idx] !== null) ? curPcts[idx] : 0;
    });

    this.updatePrizePercentages(null, false);

    if (this.settingRoundsCount) this.settingRoundsCount.value = this.state.roundsCount;

    const cfg = BurracoExcel._getConfig ? BurracoExcel._getConfig() : (window.BURRACO_CONFIG || {});
    const defaultBye = cfg.defaultByePoints !== undefined ? cfg.defaultByePoints : 12;
    const curBye = (this.state.settings && this.state.settings.byePoints !== undefined) ? this.state.settings.byePoints : defaultBye;
    if (this.settingByePoints) this.settingByePoints.value = curBye;

    const defaultByeMp = cfg.defaultByeMatchPoints !== undefined ? cfg.defaultByeMatchPoints : 1200;
    const curByeMp = (this.state.settings && this.state.settings.byeMatchPoints !== undefined) ? this.state.settings.byeMatchPoints : defaultByeMp;
    if (this.settingByeMatchPoints) this.settingByeMatchPoints.value = curByeMp;

    this.applySettingsVisibility();
  }

  isAdvancedOptionsEnabled() {
    try {
      return localStorage.getItem('burraco_advanced_options') === 'true';
    } catch {
      return false;
    }
  }

  applySettingsVisibility() {
    const showAdvanced = this.isAdvancedOptionsEnabled();
    if (this.toggleAdvanced) {
      this.toggleAdvanced.checked = showAdvanced;
    }
    document.querySelectorAll('[data-advanced-only="true"]').forEach(el => {
      el.style.display = showAdvanced ? '' : 'none';
    });

    if (this.btnLotteryToolbar) {
      const showExtraction = Boolean(this.state.settings && this.state.settings.showExtraction) && !this.state.registrationConfirmed;
      this.btnLotteryToolbar.style.display = showExtraction ? 'inline-flex' : 'none';
    }
    if (this.tabBtnPodium) {
      this.tabBtnPodium.style.display = this.state.settings.showPodium ? 'flex' : 'none';
      if (this.tabsNav) {
        if (!this.state.settings.showPodium) {
          this.tabsNav.classList.add('podium-hidden');
        } else {
          this.tabsNav.classList.remove('podium-hidden');
        }
      }
    }
  }

  renderPrizepoolInfoModal() {
    const summaryEl = document.getElementById('prizepool-info-summary');
    const listEl = document.getElementById('prizepool-info-list');
    if (!summaryEl || !listEl) return;

    const validPairs = (this.state.pairs || []).filter(p => p.name && p.name.trim() !== '');
    const pairsCount = validPairs.length;
    const cfgPrize = (typeof window !== 'undefined' && window.BURRACO_CONFIG && window.BURRACO_CONFIG.prizepool) || {};
    const fee = (this.state.settings && this.state.settings.entryFeePerPlayer !== undefined)
      ? Number(this.state.settings.entryFeePerPlayer)
      : (cfgPrize.entryFeePerPlayer !== undefined ? Number(cfgPrize.entryFeePerPlayer) : 2);
    const pcts = (this.state.settings && this.state.settings.prizePercentages) || cfgPrize.percentages || [50, 30, 20, 0, 0];
    const roundingStep = (this.state.settings && this.state.settings.prizeRoundingStep !== undefined)
      ? Number(this.state.settings.prizeRoundingStep)
      : (cfgPrize.roundingStep !== undefined ? Number(cfgPrize.roundingStep) : 1);

    const result = BurracoEngine.calculatePrizepool(pairsCount, fee, pcts, roundingStep);

    const totalPlayers = pairsCount * 2;
    const paidQuotes = validPairs.reduce((sum, p) => sum + (p.paid1 ? 1 : 0) + (p.paid2 ? 1 : 0), 0);
    const collectedPot = paidQuotes * fee;
    const missingQuotes = Math.max(0, totalPlayers - paidQuotes);
    const collectedNote = pairsCount === 0
      ? ''
      : (missingQuotes === 0 ? ' (tutte pagate)' : ` (mancano ${missingQuotes})`);

    summaryEl.innerHTML = `
      <div class="prizepool-info-summary-row">
        <span>Coppie iscritte</span>
        <strong>${pairsCount} (${totalPlayers} giocatori)</strong>
      </div>
      <div class="prizepool-info-summary-row">
        <span>Quota per giocatore</span>
        <strong>${fee}€</strong>
      </div>
      <div class="prizepool-info-summary-row">
        <span>Incassato</span>
        <strong>${collectedPot}€ / ${result.totalPot}€<span style="font-weight:500; color:var(--text-muted);">${collectedNote}</span></strong>
      </div>
      <div class="prizepool-info-summary-row prizepool-info-total">
        <span>Montepremi totale</span>
        <span>${result.totalPot}€</span>
      </div>
    `;

    const activePrizes = (result.prizes || []).filter(p => p.teamPrize > 0);
    if (pairsCount === 0 || result.totalPot <= 0 || activePrizes.length === 0) {
      listEl.innerHTML = `<div class="prizepool-info-empty">Nessun premio calcolato al momento. Aggiungi almeno una coppia e verifica quota e percentuali nelle Impostazioni.</div>`;
      return;
    }

    listEl.innerHTML = activePrizes.map(p => {
      const pct = Number(pcts[p.rank - 1]) || 0;
      return `
        <div class="prizepool-info-item">
          <span class="prizepool-info-rank">${p.rank}° Posto (${pct}%)</span>
          <span class="prizepool-info-amount">${p.teamPrize}€ <small style="font-weight: 500; color: var(--text-muted)">(${p.singlePrize}€ a testa)</small></span>
        </div>
      `;
    }).join('');
  }

  updatePrizePercentages(activeInput = null, shouldSave = true) {
    if (!this.settingPrizePcts) return;

    if (activeInput) {
      let otherSum = 0;
      this.settingPrizePcts.forEach(inp => {
        if (inp && inp !== activeInput) {
          const val = parseFloat(inp.value) || 0;
          otherSum += Math.max(0, Math.min(100, val));
        }
      });

      const maxAllowed = Math.max(0, 100 - otherSum);
      const rawVal = activeInput.value ? activeInput.value.trim() : '';

      if (rawVal !== '') {
        let currentVal = parseFloat(rawVal);
        if (isNaN(currentVal) || currentVal < 0) {
          activeInput.value = 0;
        } else if (currentVal > maxAllowed) {
          activeInput.value = maxAllowed;
          if (this.prizePctHint) {
            this.prizePctHint.textContent = maxAllowed > 0
              ? `Valore limitato a ${maxAllowed}% per non superare il 100% totale.`
              : `Totale già al 100%. Riduci prima un'altra quota per aumentare questa.`;
            clearTimeout(this._prizeHintTimer);
            this._prizeHintTimer = setTimeout(() => {
              if (this.prizePctHint) this.prizePctHint.textContent = '';
            }, 3500);
          }
        } else if (this.prizePctHint && this.prizePctHint.textContent) {
          this.prizePctHint.textContent = '';
        }
      }
    }

    let total = 0;
    const pcts = this.settingPrizePcts.map(inp => {
      const v = Math.max(0, Math.min(100, parseFloat(inp?.value) || 0));
      total += v;
      return v;
    });

    if (this.prizePctBadge) {
      if (total === 100) {
        this.prizePctBadge.textContent = '✓';
        this.prizePctBadge.style.background = '#ECFDF5';
        this.prizePctBadge.style.color = '#059669';
        this.prizePctBadge.style.borderColor = '#A7F3D0';
      } else if (total < 100) {
        const rem = 100 - total;
        this.prizePctBadge.textContent = `Totale: ${total}% (Disponibile: ${rem}%)`;
        this.prizePctBadge.style.background = '#EFF6FF';
        this.prizePctBadge.style.color = '#1D4ED8';
        this.prizePctBadge.style.borderColor = '#BFDBFE';
      } else {
        this.prizePctBadge.textContent = `Totale: ${total}% (> 100%)`;
        this.prizePctBadge.style.background = '#FEF2F2';
        this.prizePctBadge.style.color = '#DC2626';
        this.prizePctBadge.style.borderColor = '#FECACA';
      }
    }

    const fee = Math.max(0, parseFloat(this.settingEntryFee?.value) || 0);
    this.state.settings.entryFeePerPlayer = fee;
    this.state.settings.prizePercentages = pcts;
    if (shouldSave) {
      this.saveState();
      this.renderMasterTable();
    }
  }

  // ==========================================
  // EVENT BINDINGS
  // ==========================================
  bindEvents() {
    // Title changes
    this.titleInput?.addEventListener('input', (e) => {
      this.state.title = e.target.value.trim() || 'Torneo di Burraco';
      if (this.podiumTitle) this.podiumTitle.textContent = this.state.title;
      if (this.printTitle) this.printTitle.textContent = this.state.title;
      this.saveState();
    });

    // Navigation Tabs
    this.tabsNav?.addEventListener('click', (e) => {
      const btn = e.target.closest('.tab-btn');
      if (!btn) return;
      const targetTab = btn.dataset.tab;
      if (targetTab) {
        this.switchTab(targetTab);
      }
    });

    // Round navigation buttons
    this.btnPrevRound?.addEventListener('click', () => {
      if (this.state.activeRoundIndex > 0) {
        this.state.activeRoundIndex--;
        this.state.unlockedRounds = {};
        this.saveState();
        this.renderTabs();
        this.renderRoundView();
      }
    });

    this.btnNextRound?.addEventListener('click', () => {
      if (this.state.activeRoundIndex >= this.state.roundsCount - 1) {
        this.switchTab('master');
        return;
      }
      const nextIdx = this.state.activeRoundIndex + 1;
      if (!this.isRoundAccessibleOrFilled(nextIdx)) {
        this.showFeedbackModal({
          title: 'Turno Successivo Bloccato',
          message: `Completa i punteggi del Turno ${this.state.activeRoundIndex + 1} prima di passare al turno successivo.`,
          icon: '🔒'
        });
        return;
      }
      this.confirmInvalidRoundsAndProceed(nextIdx, () => {
        this.state.activeRoundIndex = nextIdx;
        this.state.highestRoundReached = Math.max(this.getHighestRoundReached(), this.state.activeRoundIndex);
        this.state.unlockedRounds = {};
        this.saveState();
        this.renderTabs();
        this.renderRoundView();
      });
    });

    // Global Action Buttons
    this.btnPrint?.addEventListener('click', () => this.exportLeaderboardImage());
    this.btnPrizepoolInfo?.addEventListener('click', () => this.openModal('modalPrizepoolInfo'));
    this.badgeGiornata?.addEventListener('click', () => this.openModal('modalEditDate'));
    this.btnOpenSettings?.addEventListener('click', () => this.openModal('modalSettings'));

    // Search filters
    this.masterSearchInput?.addEventListener('input', (e) => {
      this.state.searchFilter = e.target.value.trim().toLowerCase();
      this.renderMasterTable();
    });

    this.roundSearchInput?.addEventListener('input', (e) => {
      this.roundSearchFilter = e.target.value.trim().toLowerCase();
      if (typeof CSS === 'undefined' || !CSS.supports || !CSS.supports('field-sizing', 'content')) {
        const len = e.target.value.length;
        e.target.style.width = len > 12 ? Math.min(250, 130 + (len - 12) * 8) + 'px' : '';
      }
      this.renderRoundView();
    });

    this.initialSearchInput?.addEventListener('input', (e) => {
      this.state.initialSearchFilter = e.target.value.trim().toLowerCase();
      this.renderInitialTable();
    });

    // Toolbar and Quick Action Buttons
    const btnAddPair = document.getElementById('btn-add-pair-row') || document.getElementById('btn-add-pair');
    btnAddPair?.addEventListener('click', () => this.addNewPairRow());
    this.btnToggleRegistrationLock?.addEventListener('click', () => this.toggleRegistrationLock());
    this.btnUnlockRoundScores?.addEventListener('click', () => this.unlockCurrentRoundScores());
    this.btnLotteryToolbar?.addEventListener('click', () => this.openModal('modalLottery'));

    // Export Buttons (Toolbar & Settings Modal)
    const btnExportExcel = document.getElementById('btn-modal-export-excel') || document.getElementById('btn-export-excel');
    btnExportExcel?.addEventListener('click', () => this.exportExcel());
    document.getElementById('btn-export-excel-round')?.addEventListener('click', () => this.exportExcel());

    const btnExportJson = document.getElementById('btn-modal-export-json') || document.getElementById('btn-export-json');
    btnExportJson?.addEventListener('click', () => {
      const utils = typeof window !== 'undefined' ? window.BurracoUtils : null;
      const safeTitle = (this.state.title || 'torneo').replace(/[^a-z0-9]/gi, '_').toLowerCase();
      const dateStr = (this.state.currentGiornataKey && this.state.currentGiornataKey.replace(/^serata_/, '')) || (utils ? utils.getDateGGMMAA() : 'backup');
      const filenameInput = document.getElementById('input-custom-save-filename');
      if (filenameInput) {
        filenameInput.value = `${safeTitle}_backup_${dateStr}.json`;
      }
      this.openModal('modalSaveCustomLocation');
    });

    document.getElementById('btn-cancel-save-custom')?.addEventListener('click', () => this.closeModal('modalSaveCustomLocation'));
    document.getElementById('close-save-custom-modal')?.addEventListener('click', () => this.closeModal('modalSaveCustomLocation'));
    document.getElementById('btn-execute-save-custom')?.addEventListener('click', () => {
      const filenameInput = document.getElementById('input-custom-save-filename');
      let customFilename = filenameInput ? filenameInput.value.trim() : '';
      if (!customFilename) {
        customFilename = 'statistiche_tornei_backup.json';
      }
      if (!customFilename.toLowerCase().endsWith('.json')) {
        customFilename += '.json';
      }

      BurracoExcel.exportBackupJSON(this.state, customFilename, (res) => {
        this.closeModal('modalSaveCustomLocation');
        if (res && res.success) {
          if (res.path) {
            this.showFeedbackModal({
              title: 'Copia Salvata',
              message: 'Copia del torneo salvata con successo nella posizione scelta.',
              detail: `Percorso: ${res.path}`,
              icon: '💾'
            });
          } else {
            this.showFeedbackModal({
              title: 'Copia Scaricata',
              message: 'Copia del torneo salvata con successo.',
              detail: `File: ${res.fileName}`,
              icon: '💾'
            });
          }
        } else if (res && res.cancelled) {
          // Dialog annullato dall'utente
        } else if (res && res.error) {
          this.showFeedbackModal({
            title: 'Errore Salvataggio',
            message: 'Si è verificato un errore durante il salvataggio della copia.',
            detail: res.error,
            icon: '❌'
          });
        }
      });
    });

    document.getElementById('btn-modal-open-config')?.addEventListener('click', () => {
      this.openModal('modalCustomConfig');
    });
    document.getElementById('btn-save-config')?.addEventListener('click', () => {
      this.saveCustomConfig();
    });
    document.getElementById('btn-cancel-config')?.addEventListener('click', () => {
      this.closeModal('modalCustomConfig');
    });
    document.getElementById('close-config-modal')?.addEventListener('click', () => {
      this.closeModal('modalCustomConfig');
    });
    document.getElementById('config-input-tournament-name')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.saveCustomConfig();
      }
    });

    document.getElementById('btn-modal-open-evenings')?.addEventListener('click', () => {
      this.openModal('modalSelectEvening');
    });
    document.getElementById('btn-close-evenings-modal')?.addEventListener('click', () => {
      this.closeModal('modalSelectEvening');
    });
    document.getElementById('close-select-evening-modal')?.addEventListener('click', () => {
      this.closeModal('modalSelectEvening');
    });

    // Import JSON File
    const fileInput = document.getElementById('input-import-json');
    const btnImportJson = document.getElementById('btn-modal-import-json') || document.getElementById('btn-trigger-import-json');
    btnImportJson?.addEventListener('click', () => fileInput?.click());
    fileInput?.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (file) {
        const reader = new FileReader();
        reader.onload = (ev) => {
          try {
            const parsed = JSON.parse(ev.target.result);
            const res = BurracoStorage.mergeBackupData(this.state, parsed);
            if (res && res.success) {
              this.syncSettingsUI();
              this.render();
              this.closeModal('modalSettings');
              if (res.addedCount > 0) {
                this.showFeedbackModal({
                  title: 'Backup Unito',
                  message: 'Backup unito con successo allo storico!',
                  detail: `Aggiunte ${res.addedCount} nuove serate allo storico (totale serate archiviate: ${res.totalCount}).`,
                  icon: '✅'
                });
              } else {
                this.showFeedbackModal({
                  title: 'Nessuna Nuova Serata',
                  message: 'Nessuna nuova serata aggiunta allo storico.',
                  detail: `Le serate nel file erano già presenti nello storico o non contenevano dati completi (totale serate archiviate: ${res.totalCount}).`,
                  icon: 'ℹ️'
                });
              }
            } else {
              this.showFeedbackModal({
                title: 'File Non Valido',
                message: 'Il file JSON selezionato non contiene dati compatibili per il torneo.',
                icon: '⚠️'
              });
            }
          } catch (err) {
            console.error('Errore lettura JSON:', err);
            this.showFeedbackModal({
              title: 'Errore Lettura Backup',
              message: 'Il formato del file selezionato non è un JSON valido.',
              detail: String(err && err.message ? err.message : err),
              icon: '❌'
            });
          } finally {
            fileInput.value = '';
          }
        };
        reader.readAsText(file);
      }
    });

    // Clear Tournament Data Button in Settings (Apre mini modale personalizzata)
    document.getElementById('btn-modal-clear-data')?.addEventListener('click', () => {
      this.openModal('modalConfirmClear');
    });

    // Lottery Actions
    const btnDrawRandom = document.getElementById('btn-run-random-lottery') || document.getElementById('btn-draw-random-lottery');
    btnDrawRandom?.addEventListener('click', () => this.runRandomLottery());

    const btnDrawSeq = document.getElementById('btn-run-sequential-lottery') || document.getElementById('btn-draw-sequential-lottery');
    btnDrawSeq?.addEventListener('click', () => this.runSequentialLottery());

    this.toggleAdvanced?.addEventListener('change', (e) => {
      try {
        localStorage.setItem('burraco_advanced_options', e.target.checked ? 'true' : 'false');
      } catch { /* ignore storage errors */ }
      this.applySettingsVisibility();
    });

    this.toggleLottery?.addEventListener('change', (e) => {
      this.state.settings.showExtraction = e.target.checked;
      this.applySettingsVisibility();
      this.saveState();
    });

    this.togglePodium?.addEventListener('change', (e) => {
      this.state.settings.showPodium = e.target.checked;
      this.applySettingsVisibility();
      this.saveState();
    });

    this.togglePrizepool?.addEventListener('change', (e) => {
      this.state.settings.showPrizepool = e.target.checked;
      this.saveState();
      this.renderMasterTable();
    });

    this.toggleBye?.addEventListener('change', (e) => {
      this.state.settings.showBye = e.target.checked;
      this.state.settings.showByeManual = true;
      this.saveState();
      this.renderRoundView();
    });

    this.settingEntryFee?.addEventListener('input', () => this.updatePrizePercentages());
    this.settingPrizeRounding?.addEventListener('change', (e) => {
      this.state.settings.prizeRoundingStep = parseFloat(e.target.value) === 0.5 ? 0.5 : 1;
      console.info(`Impostazione arrotondamento premi: ${this.state.settings.prizeRoundingStep}€`);
      this.saveState();
      this.renderMasterTable();
    });
    this.settingPrizePcts?.forEach(inp => {
      inp?.addEventListener('input', () => this.updatePrizePercentages(inp));
      inp?.addEventListener('blur', () => {
        if (inp.value === '') {
          inp.value = 0;
          this.updatePrizePercentages(inp);
        }
      });
    });

    this.settingRoundsCount?.addEventListener('change', (e) => {
      const val = parseInt(e.target.value, 10);
      this.setRoundsCount(val);
    });

    this.settingByePoints?.addEventListener('input', (e) => {
      const raw = e.target.value.trim();
      if (raw === '') return;
      const parsed = parseInt(raw, 10);
      if (!isNaN(parsed)) {
        const clamped = Math.max(0, Math.min(20, parsed));
        if (clamped !== parsed) {
          e.target.value = clamped;
        }
      }
    });

    // Evita che la rotella del mouse modifichi accidentalmente i campi numerici durante lo scroll
    document.addEventListener('wheel', () => {
      const active = document.activeElement;
      if (active && active.tagName === 'INPUT' && active.type === 'number') {
        active.blur();
      }
    }, { passive: true });

    this.roundTableContainer?.addEventListener('scroll', () => {
      if (this.roundProtectiveOverlay && this.roundProtectiveOverlay.style.display !== 'none') {
        this.roundProtectiveOverlay.style.top = `${this.roundTableContainer.scrollTop}px`;
        this.roundProtectiveOverlay.style.height = `${this.roundTableContainer.clientHeight}px`;
      }
    });

    this.settingByePoints?.addEventListener('change', (e) => {
      const parsed = parseInt(e.target.value, 10);
      const val = Math.max(0, Math.min(20, isNaN(parsed) ? 12 : parsed));
      this.state.settings.byePoints = val;
      if (this.settingByePoints) this.settingByePoints.value = val;
      this.saveState();
      this.checkRoundScoreConsistency();
    });

    this.settingByeMatchPoints?.addEventListener('input', (e) => {
      const raw = e.target.value.trim();
      if (raw === '') return;
      const parsed = parseInt(raw, 10);
      if (!isNaN(parsed) && parsed < 0) {
        e.target.value = 0;
      }
    });

    this.settingByeMatchPoints?.addEventListener('change', (e) => {
      const cfg = BurracoExcel._getConfig ? BurracoExcel._getConfig() : (window.BURRACO_CONFIG || {});
      const fallback = cfg.defaultByeMatchPoints !== undefined ? cfg.defaultByeMatchPoints : 1200;
      const parsed = parseInt(e.target.value, 10);
      const val = Math.max(0, isNaN(parsed) ? fallback : parsed);
      this.state.settings.byeMatchPoints = val;
      if (this.settingByeMatchPoints) this.settingByeMatchPoints.value = val;
      this.saveState();
      this.renderRoundView();
    });

    // New Tournament Modal
    this.btnOpenNewTournament?.addEventListener('click', () => {
      this.openModal('modalNewTournament');
    });
    document.getElementById('close-new-tournament-modal')?.addEventListener('click', () => {
      this.closeModal('modalNewTournament');
    });
    document.getElementById('btn-cancel-new-tournament')?.addEventListener('click', () => {
      this.closeModal('modalNewTournament');
    });
    document.getElementById('btn-confirm-new-evening')?.addEventListener('click', () => {
      this.startNewEvening();
    });

    // Unified App Update Manager (PWA + Desktop)
    document.getElementById('btn-app-update')?.addEventListener('click', () => {
      this.applyPendingUpdate();
    });

    // Close buttons on all modals
    document.getElementById('close-settings-modal')?.addEventListener('click', () => this.closeModal('modalSettings'));
    document.getElementById('btn-close-settings')?.addEventListener('click', () => this.closeModal('modalSettings'));
    document.getElementById('close-add-pair-modal')?.addEventListener('click', () => this.closeModal('modalAddPair'));
    document.getElementById('btn-cancel-add-pair')?.addEventListener('click', () => this.closeModal('modalAddPair'));
    document.getElementById('close-edit-pair-modal')?.addEventListener('click', () => this.closeModal('modalEditPair'));
    document.getElementById('btn-cancel-edit-pair')?.addEventListener('click', () => this.closeModal('modalEditPair'));
    document.getElementById('close-lottery-modal')?.addEventListener('click', () => this.closeModal('modalLottery'));
    document.getElementById('btn-close-lottery')?.addEventListener('click', () => this.closeModal('modalLottery'));
    document.getElementById('close-confirm-delete-modal')?.addEventListener('click', () => this.closeModal('modalConfirmDelete'));
    document.getElementById('btn-cancel-delete')?.addEventListener('click', () => this.closeModal('modalConfirmDelete'));
    document.getElementById('close-export-image-modal')?.addEventListener('click', () => this.closeModal('modalExportImage'));
    document.getElementById('btn-close-export-modal')?.addEventListener('click', () => this.closeModal('modalExportImage'));
    document.getElementById('close-confirm-clear-modal')?.addEventListener('click', () => this.closeModal('modalConfirmClear'));
    document.getElementById('btn-cancel-clear')?.addEventListener('click', () => this.closeModal('modalConfirmClear'));
    document.getElementById('close-prizepool-info-modal')?.addEventListener('click', () => this.closeModal('modalPrizepoolInfo'));
    document.getElementById('btn-close-prizepool-info')?.addEventListener('click', () => this.closeModal('modalPrizepoolInfo'));
    document.getElementById('btn-dev-logs-easter-egg')?.addEventListener('click', () => this.openModal('modalDevLogs'));
    document.getElementById('close-dev-logs-modal')?.addEventListener('click', () => this.closeModal('modalDevLogs'));
    document.getElementById('btn-close-dev-logs')?.addEventListener('click', () => this.closeModal('modalDevLogs'));
    document.getElementById('btn-refresh-dev-logs')?.addEventListener('click', () => this.renderDevLogsModal());
    document.getElementById('btn-clear-dev-logs')?.addEventListener('click', () => {
      if (window.__burracoLogs) window.__burracoLogs.length = 0;
      this.renderDevLogsModal();
    });
    document.getElementById('btn-copy-dev-logs')?.addEventListener('click', async () => {
      const out = document.getElementById('dev-logs-output');
      if (out && navigator.clipboard) {
        try { await navigator.clipboard.writeText(out.textContent || ''); } catch { /* ignore */ }
      }
    });
    document.getElementById('close-edit-date-modal')?.addEventListener('click', () => this.closeModal('modalEditDate'));
    document.getElementById('btn-cancel-edit-date')?.addEventListener('click', () => this.closeModal('modalEditDate'));
    document.getElementById('form-edit-date')?.addEventListener('submit', (e) => {
      e.preventDefault();
      if (this.inputEditDate && this.inputEditDate.value) {
        this.changeEveningDate(this.inputEditDate.value);
      }
    });

    document.getElementById('close-confirm-load-evening-modal')?.addEventListener('click', () => {
      this.pendingLoadEveningKey = null;
      this.closeModal('modalConfirmLoadEvening');
    });
    document.getElementById('btn-cancel-load-evening')?.addEventListener('click', () => {
      this.pendingLoadEveningKey = null;
      this.closeModal('modalConfirmLoadEvening');
    });
    document.getElementById('btn-confirm-load-evening')?.addEventListener('click', () => {
      const key = this.pendingLoadEveningKey;
      this.pendingLoadEveningKey = null;
      this.closeModal('modalConfirmLoadEvening');
      if (key) {
        this.loadEvening(key);
      }
    });

    document.getElementById('close-feedback-modal')?.addEventListener('click', () => this.closeModal('modalFeedback'));
    document.getElementById('btn-close-feedback')?.addEventListener('click', () => this.closeModal('modalFeedback'));

    this.btnCopyImageAgain?.addEventListener('click', () => {
      if (this.currentExportBlob && typeof navigator !== 'undefined' && navigator.clipboard && typeof ClipboardItem !== 'undefined') {
        navigator.clipboard.write([new ClipboardItem({ 'image/png': this.currentExportBlob })]).then(() => {
          if (this.btnCopyImageAgain) {
            const originalHTML = this.btnCopyImageAgain.innerHTML;
            this.btnCopyImageAgain.innerHTML = '<span class="btn-icon">✓</span> Copiata!';
            setTimeout(() => {
              if (this.btnCopyImageAgain) this.btnCopyImageAgain.innerHTML = originalHTML;
            }, 2000);
          }
        }).catch(err => console.warn('Errore ricopia immagine:', err));
      }
    });

    this.btnShareImage?.addEventListener('click', async () => {
      if (!this.currentExportBlob) return;
      try {
        const fileName = this.currentExportFileName || 'Classifica_Burraco.png';
        const file = new File([this.currentExportBlob], fileName, { type: 'image/png' });
        if (typeof navigator !== 'undefined' && navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: 'Classifica Burraco'
          });
        } else if (typeof navigator !== 'undefined' && navigator.share) {
          await navigator.share({
            title: 'Classifica Burraco',
            text: 'Classifica del torneo di Burraco'
          });
        }
      } catch (err) {
        if (err && err.name !== 'AbortError') {
          console.warn('Condivisione non riuscita:', err);
        }
      }
    });

    this.btnConfirmDelete?.addEventListener('click', () => {
      if (this.pendingDeletePairId) {
        this.state.pairs = this.state.pairs.filter(p => p.id !== this.pendingDeletePairId);
        this.pendingDeletePairId = null;
        this.saveState();
        this.renderInitialTable();
        this.closeModal('modalConfirmDelete');
      }
    });

    this.btnConfirmClear?.addEventListener('click', () => {
      this.state.pairs = [];
      this.saveState();
      this.render();
      this.closeModal('modalConfirmClear');
      this.closeModal('modalSettings');
    });

    // Close modals on backdrop click or Escape key
    document.querySelectorAll('.modal-backdrop').forEach(modal => {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) {
          modal.classList.remove('active');
        }
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.modal-backdrop.active').forEach(m => m.classList.remove('active'));
      }
    });

    // Disabilita pull-to-refresh e rimbalzo elastico di pagina su iOS Safari / PWA
    document.addEventListener('touchmove', (e) => {
      const scrollable = e.target.closest('.table-container, .modal-dialog, .podium-card, .table-card');
      if (!scrollable) {
        e.preventDefault();
      }
    }, { passive: false });

    // Keyboard navigation in Round Table
    this.roundTable?.addEventListener('keydown', (e) => this.handleRoundTableKeyboard(e));
  }

  // ==========================================
  // TAB NAVIGATION CONTROLLER
  // ==========================================
  switchTab(tabKey) {
    if (!this.state.registrationConfirmed && (tabKey.startsWith('round-') || tabKey === 'master' || tabKey === 'podium')) {
      this.showFeedbackModal({
        title: 'Iscrizioni Non Confermate',
        message: 'Conferma le iscrizioni nel Tabellone Iniziale prima di accedere ai turni di gioco.',
        icon: '🔒'
      });
      return;
    }

    if (tabKey.startsWith('round-')) {
      const rIdx = parseInt(tabKey.replace('round-', ''), 10);
      if (!this.isRoundAccessibleOrFilled(rIdx)) {
        this.showFeedbackModal({
          title: 'Turno Bloccato',
          message: `Completa i punteggi del turno precedente prima di accedere al Turno ${rIdx + 1}.`,
          icon: '🔒'
        });
        return;
      }
      this.confirmInvalidRoundsAndProceed(rIdx, () => {
        console.info(`Cambio scheda -> Turno ${rIdx + 1}`);
        this.state.activeRoundIndex = rIdx;
        this.state.highestRoundReached = Math.max(this.getHighestRoundReached(), rIdx);
        this.state.currentTab = 'round';
        this.finalizeSwitchTab();
      });
      return;
    } else if (tabKey === 'master' || tabKey === 'podium') {
      if (!this.areAllRoundsFilled()) {
        this.showFeedbackModal({
          title: 'Classifica Non Disponibile',
          message: `Completa tutti i ${this.state.roundsCount} turni di gioco prima di accedere alla classifica finale.`,
          icon: '🔒'
        });
        return;
      }
      this.confirmInvalidRoundsAndProceed(this.state.roundsCount, () => {
        this.state.currentTab = tabKey;
        this.finalizeSwitchTab();
      });
      return;
    } else {
      this.state.currentTab = tabKey;
    }

    this.finalizeSwitchTab();
  }

  finalizeSwitchTab() {

    this.state.unlockedRounds = {};
    this.saveState();

    // Toggle button active classes
    this.tabsNav?.querySelectorAll('.tab-btn').forEach(btn => {
      const isInitial = btn.dataset.tab === 'initial' && this.state.currentTab === 'initial';
      const isMaster = btn.dataset.tab === 'master' && this.state.currentTab === 'master';
      const isPodium = btn.dataset.tab === 'podium' && this.state.currentTab === 'podium';
      const isRound = btn.dataset.tab === `round-${this.state.activeRoundIndex}` && this.state.currentTab === 'round';

      if (isInitial || isMaster || isPodium || isRound) {
        btn.classList.add('active');
      } else {
        btn.classList.remove('active');
      }
    });

    // Toggle view panels
    Object.keys(this.viewPanels).forEach(key => {
      if (this.viewPanels[key]) {
        if (key === this.state.currentTab) {
          this.viewPanels[key].classList.add('active');
        } else {
          this.viewPanels[key].classList.remove('active');
        }
      }
    });

    // Show "Nuova Serata" button only in Tabellone Iniziale
    if (this.btnOpenNewTournament) {
      this.btnOpenNewTournament.style.display = (this.state.currentTab === 'initial') ? 'inline-flex' : 'none';
    }

    // Re-render corresponding views
    if (this.state.currentTab === 'initial') {
      this.renderInitialTable();
    } else if (this.state.currentTab === 'round') {
      this.renderRoundView();
    } else if (this.state.currentTab === 'master') {
      this.renderMasterTable();
    } else if (this.state.currentTab === 'podium') {
      this.renderPodium();
    }
  }

  // ==========================================
  // RENDER COORDINATOR
  // ==========================================
  render() {
    this.renderTabs();
    this.updatePrintButtonState();
    this.renderInitialTable();
    this.renderMasterTable();
    this.renderRoundView();
    this.renderPodium();

    // Update stats
    if (this.statTotalPairs) {
      const validCount = this.state.pairs.filter(p => p.name && p.name.trim() !== '').length;
      this.statTotalPairs.textContent = validCount;
    }
    if (this.statCurrentRound) {
      this.statCurrentRound.textContent = `Turno ${this.state.activeRoundIndex + 1} di ${this.state.roundsCount}`;
    }
    if (this.printTitle) {
      this.printTitle.textContent = this.state.title;
    }
    if (this.printDate) {
      let printDateStr = '';
      if (this.state.currentGiornataKey) {
        const m = this.state.currentGiornataKey.match(/^serata_(\d{2})(\d{2})(\d{2})/);
        if (m) printDateStr = `${m[1]}/${m[2]}/20${m[3]}`;
      }
      this.printDate.textContent = `Data: ${printDateStr || new Date().toLocaleDateString('it-IT')}`;
    }
    if (this.badgeGiornata) {
      const dateText = BurracoUtils.formatGiornataLabel(this.state.currentGiornataKey);
      this.badgeGiornata.textContent = dateText || '';
    }

    // Show Nuova Serata only on Tabellone Iniziale
    if (this.btnOpenNewTournament) {
      this.btnOpenNewTournament.style.display = (this.state.currentTab === 'initial') ? 'inline-flex' : 'none';
    }
  }

  getRoundValidationStatus(roundIdx) {
    const validPairs = (this.state.pairs || []).filter(p => p && p.name && p.name.trim() !== '');
    if (validPairs.length === 0) {
      return { empty: true, allFilled: false, valid: false, hasOutOfRange: false, message: '' };
    }

    let allFilled = true;
    let totalVP = 0;
    let hasOutOfRangeScore = false;
    const vpScores = [];

    for (const pair of validPairs) {
      const sc = pair.scores && pair.scores[roundIdx];
      if (!sc || sc.vp === null || sc.vp === undefined || sc.vp === '') {
        allFilled = false;
        break;
      }
      const num = Number(sc.vp);
      if (isNaN(num)) {
        allFilled = false;
        break;
      }
      if (num < 0 || num > 20) {
        hasOutOfRangeScore = true;
      }
      totalVP += num;
      vpScores.push(num);
    }

    if (!allFilled) {
      return { empty: false, allFilled: false, valid: false, hasOutOfRange: false, message: '' };
    }

    const cfg = BurracoExcel._getConfig ? BurracoExcel._getConfig() : (window.BURRACO_CONFIG || {});
    const defaultBye = cfg.defaultByePoints !== undefined ? cfg.defaultByePoints : 12;
    const byePoints = (this.state.settings && this.state.settings.byePoints !== undefined)
      ? Number(this.state.settings.byePoints)
      : defaultBye;

    const res = BurracoEngine.validateRoundVpSum(vpScores, validPairs.length, byePoints);
    const hasOutOfRange = hasOutOfRangeScore || res.hasOutOfRange;
    const valid = !hasOutOfRange && Boolean(res.valid);

    let message = '';
    if (hasOutOfRange) {
      message = `Attenzione Turno ${roundIdx + 1}: I singoli punteggi VP devono essere compresi tra 0 e 20!`;
    } else if (valid) {
      const detail = res.isOdd
        ? `(${res.completeTables} tavoli da 20 VP + ${res.byePoints} VP riposo)`
        : `(${res.completeTables} tavoli completi da 20 VP)`;
      message = `Turno ${roundIdx + 1} valido: Totale di ${totalVP} VP corretto per ${res.numPairs} squadre ${detail}`;
    } else {
      const detail = res.isOdd
        ? `(attesi esattamente ${res.expectedVP} VP: ${res.completeTables} tavoli da 20 VP + ${res.byePoints} VP riposo)`
        : `(attesi esattamente ${res.expectedVP} VP per ${res.completeTables} tavoli da 20 VP)`;
      message = `Attenzione Turno ${roundIdx + 1}: Totale inserito di ${totalVP} VP non corretto ${detail}. Verifica i punteggi inseriti nei tavoli.`;
    }

    return {
      empty: false,
      allFilled: true,
      valid,
      hasOutOfRange,
      totalVP,
      ...res,
      message
    };
  }

  isRoundAllFilled(roundIdx) {
    return this.getRoundValidationStatus(roundIdx).allFilled;
  }

  areAllRoundsFilled() {
    const count = Math.max(1, parseInt(this.state.roundsCount, 10) || 1);
    for (let r = 0; r < count; r++) {
      if (!this.isRoundAllFilled(r)) return false;
    }
    return true;
  }

  isRoundAccessibleOrFilled(rIdx) {
    if (!this.state.registrationConfirmed) return false;
    if (rIdx === 0) return true;
    for (let k = 0; k < rIdx; k++) {
      if (!this.isRoundAllFilled(k)) return false;
    }
    return true;
  }

  findFirstUnacknowledgedInvalidRound(upToRoundExclusive) {
    const ack = this.state.acknowledgedInvalidRounds || {};
    for (let k = 0; k < upToRoundExclusive; k++) {
      const status = this.getRoundValidationStatus(k);
      if (status.allFilled && !status.valid && !ack[k]) {
        return { roundIdx: k, status };
      }
    }
    return null;
  }

  confirmInvalidRoundsAndProceed(upToRoundExclusive, onProceed) {
    const invalid = this.findFirstUnacknowledgedInvalidRound(upToRoundExclusive);
    if (!invalid) {
      onProceed();
      return;
    }
    this.showConfirmModal({
      title: 'Attenzione: Punteggi Non Validi',
      message: invalid.status.message,
      detail: 'Vuoi comunque procedere oppure tornare indietro per verificare i punteggi?',
      confirmText: 'Sono consapevole',
      cancelText: 'Torna indietro',
      confirmClass: 'btn-primary',
      onConfirm: () => {
        if (!this.state.acknowledgedInvalidRounds) this.state.acknowledgedInvalidRounds = {};
        this.state.acknowledgedInvalidRounds[invalid.roundIdx] = true;
        this.saveState();
        this.confirmInvalidRoundsAndProceed(upToRoundExclusive, onProceed);
      }
    });
  }

  isRoundAccessible(rIdx) {
    const cfg = BurracoExcel._getConfig ? BurracoExcel._getConfig() : (window.BURRACO_CONFIG || {});
    const byePoints = (this.state.settings && this.state.settings.byePoints !== undefined)
      ? Number(this.state.settings.byePoints)
      : (cfg.defaultByePoints !== undefined ? cfg.defaultByePoints : 12);

    return BurracoEngine.isRoundAccessible(
      this.state.pairs,
      rIdx,
      byePoints,
      Boolean(this.state.registrationConfirmed)
    );
  }

  renderTabs() {
    if (!this.roundTabsContainer) return;
    this.roundTabsContainer.innerHTML = '';

    const isRegistrationLocked = !this.state.registrationConfirmed;

    for (let i = 0; i < this.state.roundsCount; i++) {
      const isAccessible = this.isRoundAccessibleOrFilled(i);
      const isLocked = !isAccessible;
      const tabBtn = document.createElement('button');
      tabBtn.className = 'tab-btn' + (isLocked ? ' tab-locked' : '');
      if (isRegistrationLocked) {
        tabBtn.title = 'Conferma le iscrizioni nel Tabellone Iniziale prima di aprire i turni';
      } else if (isLocked) {
        tabBtn.title = `Completa il Turno ${i} prima di aprire il Turno ${i + 1}`;
      }
      tabBtn.dataset.tab = `round-${i}`;
      if (this.state.currentTab === 'round' && this.state.activeRoundIndex === i) {
        tabBtn.classList.add('active');
      }
      tabBtn.innerHTML = `<span class="tab-icon">🎯</span> Turno ${i + 1}`;
      this.roundTabsContainer.appendChild(tabBtn);
    }

    const areAllFilled = this.areAllRoundsFilled();

    const tabMaster = document.getElementById('tab-btn-master');
    if (tabMaster) {
      if (isRegistrationLocked) {
        tabMaster.classList.add('tab-locked');
        tabMaster.title = 'Conferma le iscrizioni nel Tabellone Iniziale prima di visualizzare la classifica';
      } else if (!areAllFilled) {
        tabMaster.classList.add('tab-locked');
        tabMaster.title = `Completa tutti i ${this.state.roundsCount} turni per sbloccare la classifica`;
      } else {
        tabMaster.classList.remove('tab-locked');
        tabMaster.title = 'Visualizza la classifica finale';
      }
    }

    const tabPodium = document.getElementById('tab-btn-podium');
    if (tabPodium) {
      if (isRegistrationLocked || !areAllFilled) {
        tabPodium.classList.add('tab-locked');
        tabPodium.title = `Completa tutti i ${this.state.roundsCount} turni per sbloccare il podio`;
      } else {
        tabPodium.classList.remove('tab-locked');
        tabPodium.title = 'Visualizza il podio';
      }
    }
  }

  hasAnyScores() {
    return this.state.pairs.some(p => p && Array.isArray(p.scores) && p.scores.some(s => s && (s.vp !== null && s.vp !== undefined && s.vp !== '' || s.mp !== null && s.mp !== undefined && s.mp !== '')));
  }

  removeEmptyPairs() {
    this.state.pairs = (this.state.pairs || []).filter(p => p && p.name && p.name.trim() !== '');
    return this.state.pairs;
  }

  toggleRegistrationLock() {
    if (!this.state.registrationConfirmed) {
      // 1. Elimina righe con nome vuoto
      this.removeEmptyPairs();

      // 2. Controllo minimo 2 coppie
      if (this.state.pairs.length < 2) {
        this.showFeedbackModal({
          title: 'Coppie Insufficienti',
          message: 'Inserisci almeno 2 coppie con nome compilato prima di confermare le iscrizioni.',
          icon: '⚠️'
        });
        this.renderInitialTable();
        return;
      }

      // 3. Assegna numeri identificativi mancanti in modo casuale preservando inserimenti manuali
      BurracoEngine.assignMissingLots(this.state.pairs);

      // Ordina per numero identificativo crescente
      this.state.pairs.sort((a, b) => a.lotNumber - b.lotNumber);

      this.state.registrationConfirmed = true;
      console.info(`Iscrizioni confermate (${this.state.pairs.length} coppie)`);
      this.saveState();
      this.render();

      // Rimani sulla schermata iniziale per permettere la consultazione dei numeri sorteggiati
    } else {
      // Sblocco iscrizioni
      const resetScoresAndUnlock = () => {
        this.state.pairs.forEach(p => {
          if (p) {
            p.scores = Array.from({ length: this.state.roundsCount }, () => ({ mp: null, vp: null }));
          }
        });
        this.state.registrationConfirmed = false;
        this.state.highestRoundReached = 0;
        this.state.unlockedRounds = {};
        this.state.acknowledgedInvalidRounds = {};
        this.saveState();
        this.render();
      };

      if (!this.hasAnyScores()) {
        resetScoresAndUnlock();
      } else {
        this.showConfirmModal({
          title: 'Riapertura Iscrizioni',
          message: 'Il torneo è già iniziato e contiene punteggi registrati.',
          detail: 'Riaprendo le iscrizioni per modificare le squadre, tutti i punteggi inseriti nei turni verranno azzerati per consentire la corretta ripartizione dei tavoli.',
          confirmText: 'Azzera Punti e Riapri',
          confirmClass: 'btn-danger',
          onConfirm: () => {
            resetScoresAndUnlock();
          }
        });
      }
    }
  }

  unlockCurrentRoundScores() {
    const roundIdx = this.state.activeRoundIndex;
    if (!this.state.unlockedRounds) this.state.unlockedRounds = {};
    this.state.unlockedRounds[roundIdx] = true;
    this.saveState();
    this.updateRoundProtectiveOverlay();
    const firstInp = this.roundTableBody?.querySelector('.round-score-input');
    if (firstInp) {
      firstInp.focus();
      firstInp.select();
    }
  }

  getHighestRoundReached() {
    let max = (this.state.highestRoundReached !== undefined) ? Number(this.state.highestRoundReached) : 0;
    if (Array.isArray(this.state.pairs)) {
      this.state.pairs.forEach(p => {
        if (Array.isArray(p.scores)) {
          p.scores.forEach((s, idx) => {
            if (s && ((s.vp !== null && s.vp !== undefined && s.vp !== '') || (s.mp !== null && s.mp !== undefined && s.mp !== ''))) {
              if (idx > max) max = idx;
            }
          });
        }
      });
    }
    return max;
  }

  updateRoundProtectiveOverlay() {
    if (!this.roundProtectiveOverlay) return;
    const roundIdx = this.state.activeRoundIndex;
    const cfg = BurracoExcel._getConfig ? BurracoExcel._getConfig() : (window.BURRACO_CONFIG || {});
    const byePoints = (this.state.settings && this.state.settings.byePoints !== undefined)
      ? Number(this.state.settings.byePoints)
      : (cfg.defaultByePoints !== undefined ? cfg.defaultByePoints : 12);

    const isCurrentComplete = this.isRoundAllFilled(roundIdx);
    const areAllComplete = this.areAllRoundsFilled();
    const isUnlocked = Boolean(this.state.unlockedRounds && this.state.unlockedRounds[roundIdx]);
    const maxReached = this.getHighestRoundReached();
    const hasAdvancedPastRound = maxReached > roundIdx;

    // A fine torneo il limite visivo viene rimosso su tutti i turni per consultazione libera.
    // Durante il torneo il blur compare solo sui turni precedenti già completati a cui si torna indietro.
    if (areAllComplete) {
      this.roundProtectiveOverlay.style.display = 'none';
      this.roundTable?.classList.remove('is-protected');
      this.setRoundInputsTabindex(0);
    } else if (hasAdvancedPastRound && isCurrentComplete && !isUnlocked) {
      if (this.roundTableContainer) {
        this.roundProtectiveOverlay.style.top = `${this.roundTableContainer.scrollTop}px`;
        this.roundProtectiveOverlay.style.height = `${this.roundTableContainer.clientHeight}px`;
        this.roundProtectiveOverlay.style.bottom = 'auto';
      }
      this.roundProtectiveOverlay.style.display = 'flex';
      this.roundTable?.classList.add('is-protected');
      this.setRoundInputsTabindex(-1);
    } else {
      this.roundProtectiveOverlay.style.display = 'none';
      this.roundTable?.classList.remove('is-protected');
      this.setRoundInputsTabindex(0);
    }
  }

  setRoundInputsTabindex(idx) {
    if (!this.roundTableBody) return;
    this.roundTableBody.querySelectorAll('.round-score-input, .btn-round-bye').forEach(el => {
      el.tabIndex = idx;
    });
  }

  // ==========================================
  // TAB 1: INITIAL PAIR REGISTRATION VIEW
  // ==========================================
  addNewPairRow() {
    if (this.state.registrationConfirmed) {
      this.showFeedbackModal({
        title: 'Iscrizioni Confermate',
        message: 'Le iscrizioni sono chiuse. Clicca su "Riapri Iscrizioni" per aggiungere o eliminare partecipanti.',
        icon: '🔒'
      });
      return;
    }
    const newPair = {
      id: 'p_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      lotNumber: null,
      name: '',
      paid1: false,
      paid2: false,
      scores: Array.from({ length: this.state.roundsCount }, () => ({ mp: null, vp: null }))
    };

    this.state.pairs.push(newPair);
    console.info('Aggiunta nuova riga coppia');
    this.saveState();
    this.renderInitialTable(newPair.id);
  }

  getPairPlayerLabels(name) {
    const parts = String(name || '').split(/\s*[-+]\s*/).map(s => s.trim()).filter(Boolean);
    return [
      parts[0] || 'Giocatore 1',
      parts[1] || 'Giocatore 2'
    ];
  }

  renderInitialTable(focusPairId = null) {
    if (this.btnToggleRegistrationLock) {
      if (this.state.registrationConfirmed) {
        this.btnToggleRegistrationLock.innerHTML = '<span class="btn-icon">🔓</span> Riapri Iscrizioni';
        this.btnToggleRegistrationLock.className = 'btn btn-secondary btn-sm';
        this.btnToggleRegistrationLock.title = 'Riapri le iscrizioni per aggiungere o eliminare partecipanti';
      } else {
        this.btnToggleRegistrationLock.innerHTML = '<span class="btn-icon">🔒</span> Conferma Iscrizioni';
        this.btnToggleRegistrationLock.className = 'btn btn-primary btn-sm';
        this.btnToggleRegistrationLock.title = 'Conferma l\'elenco coppie e avvia il torneo';
      }
    }

    if (this.btnAddPairRow) {
      this.btnAddPairRow.disabled = Boolean(this.state.registrationConfirmed);
      this.btnAddPairRow.style.opacity = this.state.registrationConfirmed ? '0.45' : '1';
      this.btnAddPairRow.style.cursor = this.state.registrationConfirmed ? 'not-allowed' : 'pointer';
    }

    this.applySettingsVisibility();

    if (!this.initialTableBody) return;
    this.initialTableBody.innerHTML = '';

    const filter = this.state.initialSearchFilter || '';

    if (this.state.pairs.length === 0) {
      const emptyRow = document.createElement('tr');
      emptyRow.innerHTML = `
        <td colspan="5" style="text-align:center; padding:32px 20px; color:var(--text-muted);">
          <div style="font-size:16px; font-weight:600; margin-bottom:6px; color:var(--text-main);">Nessuna coppia ancora inserita</div>
          <p style="font-size:14.5px; margin:0;">Clicca su <strong>➕ Aggiungi Coppia</strong> qui sotto per inserire i partecipanti.</p>
        </td>
      `;
      this.initialTableBody.appendChild(emptyRow);
      return;
    }

    this.state.pairs.forEach((pair, rowIdx) => {
      if (filter) {
        const matchesName = pair.name.toLowerCase().includes(filter);
        const matchesLot = String(pair.lotNumber || '').includes(filter);
        if (!matchesName && !matchesLot) return;
      }

      const tr = document.createElement('tr');
      tr.dataset.pairId = pair.id;

      const lotVal = (pair.lotNumber !== null && pair.lotNumber !== undefined) ? pair.lotNumber : '';
      const [p1Label, p2Label] = this.getPairPlayerLabels(pair.name);
      const paid1 = !!pair.paid1;
      const paid2 = !!pair.paid2;

      tr.innerHTML = `
        <td style="text-align:center; font-weight:700; color:var(--text-muted); font-size:15px; width:55px;">
          ${rowIdx + 1}
        </td>
        <td>
          <input type="text" class="form-control initial-name-input" 
                 data-pair-id="${pair.id}" data-row-idx="${rowIdx}"
                 value="${BurracoUtils.escapeHtml(pair.name)}" 
                 placeholder="Nome Giocatori (es. Pietro - Paolo)"
                 style="width:100%; font-size:16px; font-weight:600; padding:8px 12px;">
        </td>
        <td style="text-align:center; width:120px;">
          <div class="pair-paid-group">
            <button type="button" class="btn-paid-toggle ${paid1 ? 'paid' : ''}"
                    data-pair-id="${pair.id}" data-player-idx="1"
                    aria-pressed="${paid1}"
                    title="${BurracoUtils.escapeHtml(p1Label)}: ${paid1 ? 'Quota pagata' : 'Quota da pagare'}">
              ${paid1 ? '✓' : '€'}
            </button>
            <button type="button" class="btn-paid-toggle ${paid2 ? 'paid' : ''}"
                    data-pair-id="${pair.id}" data-player-idx="2"
                    aria-pressed="${paid2}"
                    title="${BurracoUtils.escapeHtml(p2Label)}: ${paid2 ? 'Quota pagata' : 'Quota da pagare'}">
              ${paid2 ? '✓' : '€'}
            </button>
          </div>
        </td>
        <td style="text-align:center; width:150px;">
          <input type="number" inputmode="numeric" min="1" max="999" class="form-control tabular-nums initial-lot-input" 
                 data-pair-id="${pair.id}" data-row-idx="${rowIdx}"
                 value="${lotVal}" 
                 placeholder="N°" 
                 style="width:90px; text-align:center; font-weight:700; margin:0 auto; font-size:16px; padding:8px 8px;">
        </td>
        <td style="text-align:center; width:60px;">
          <button class="btn-ghost text-danger btn-delete-initial-pair" data-pair-id="${pair.id}" title="Elimina riga" style="font-size:16px;">🗑️</button>
        </td>
      `;

      if (this.state.registrationConfirmed) {
        const delBtn = tr.querySelector('.btn-delete-initial-pair');
        if (delBtn) delBtn.style.visibility = 'hidden';
        const lotInp = tr.querySelector('.initial-lot-input');
        if (lotInp) {
          lotInp.disabled = true;
          lotInp.style.backgroundColor = '#F8FAFC';
        }
      }

      this.initialTableBody.appendChild(tr);
    });

    // Payment toggle listeners (remain editable even after registration confirmation)
    this.initialTableBody.querySelectorAll('.btn-paid-toggle').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const button = e.currentTarget;
        const pairId = button.dataset.pairId;
        const playerIdx = button.dataset.playerIdx;
        const pair = this.state.pairs.find(p => p.id === pairId);
        if (!pair) return;

        const key = playerIdx === '1' ? 'paid1' : 'paid2';
        pair[key] = !pair[key];
        const isPaid = !!pair[key];
        const labels = this.getPairPlayerLabels(pair.name);
        const label = playerIdx === '1' ? labels[0] : labels[1];

        button.classList.toggle('paid', isPaid);
        button.setAttribute('aria-pressed', String(isPaid));
        button.textContent = isPaid ? '✓' : '€';
        button.title = `${label}: ${isPaid ? 'Quota pagata' : 'Quota da pagare'}`;
        console.info(`Quota (${pair.name || pairId}) - ${label}: ${isPaid ? 'pagata' : 'da pagare'}`);
        this.saveState();
      });
    });

    // Input listeners for pair name
    this.initialTableBody.querySelectorAll('.initial-name-input').forEach(input => {
      input.addEventListener('input', (e) => {
        const pairId = e.target.dataset.pairId;
        const pair = this.state.pairs.find(p => p.id === pairId);
        if (pair) {
          pair.name = e.target.value;
          this.saveState();
        }
      });

      input.addEventListener('blur', (e) => {
        const pairId = e.target.dataset.pairId;
        const pair = this.state.pairs.find(p => p.id === pairId);
        if (pair) {
          const val = e.target.value.trim();
          pair.name = val;
          this.saveState();

          if (val) {
            const hasDuplicate = this.state.pairs.some(other => other.id !== pair.id && other.name && other.name.trim().toLowerCase() === val.toLowerCase());
            if (hasDuplicate) {
              e.target.style.borderColor = '#F59E0B';
              e.target.style.boxShadow = '0 0 0 2px rgba(245, 158, 11, 0.2)';
              e.target.title = 'Attenzione: nome coppia già presente in elenco!';
            } else {
              e.target.style.borderColor = '';
              e.target.style.boxShadow = '';
              e.target.title = '';
            }
          } else {
            e.target.style.borderColor = '';
            e.target.style.boxShadow = '';
            e.target.title = '';
          }
        }
      });

      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const rowIdx = parseInt(e.target.dataset.rowIdx, 10);
          if (rowIdx === this.state.pairs.length - 1) {
            this.addNewPairRow();
          } else {
            const nextInput = this.initialTableBody.querySelectorAll('.initial-name-input')[rowIdx + 1];
            if (nextInput) {
              nextInput.focus();
              nextInput.select();
            }
          }
        }
      });
    });

    // Input listeners for lot number
    this.initialTableBody.querySelectorAll('.initial-lot-input').forEach(input => {
      input.addEventListener('input', (e) => {
        const pairId = e.target.dataset.pairId;
        const pair = this.state.pairs.find(p => p.id === pairId);
        if (pair) {
          const val = e.target.value.trim();
          pair.lotNumber = val === '' ? null : parseInt(val, 10);
          this.saveState();
        }
      });

      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const rowIdx = parseInt(e.target.dataset.rowIdx, 10);
          if (rowIdx === this.state.pairs.length - 1) {
            this.addNewPairRow();
          } else {
            const nextInput = this.initialTableBody.querySelectorAll('.initial-name-input')[rowIdx + 1];
            if (nextInput) {
              nextInput.focus();
              nextInput.select();
            }
          }
        }
      });
    });

    // Delete buttons
    this.initialTableBody.querySelectorAll('.btn-delete-initial-pair').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const pairId = e.currentTarget.dataset.pairId;
        const pair = this.state.pairs.find(p => p.id === pairId);
        if (pair && pair.name && pair.name.trim() !== '') {
          this.pendingDeletePairId = pairId;
          const msg = document.getElementById('confirm-delete-detail') || document.getElementById('delete-pair-confirm-msg');
          if (msg) msg.textContent = pair.name;
          this.openModal('modalConfirmDelete');
        } else {
          this.state.pairs = this.state.pairs.filter(p => p.id !== pairId);
          this.saveState();
          this.renderInitialTable();
        }
      });
    });

    // Focus requested row
    if (focusPairId) {
      setTimeout(() => {
        const targetInput = this.initialTableBody.querySelector(`.initial-name-input[data-pair-id="${focusPairId}"]`);
        if (targetInput) targetInput.focus();
      }, 50);
    }
  }

  // ==========================================
  // TAB 3: MASTER LEADERBOARD VIEW
  // ==========================================
  renderMasterTable() {
    if (!this.masterTableHeadRow || !this.masterTableBody) return;

    const cfgPrize = (typeof BURRACO_CONFIG !== 'undefined' && BURRACO_CONFIG.prizepool) || {};
    const showPrizepool = (this.state.settings.showPrizepool !== undefined)
      ? !!this.state.settings.showPrizepool
      : (cfgPrize.showColumn === true);
    const prizeColTitle = cfgPrize.columnHeader || 'Premio (€)';

    // 1. Ranked pairs e calcolo dinamico larghezza colonna "Giocatori" (nome più lungo + 2 caratteri)
    const ranked = this.getRankedPairs().filter(p => p.name && p.name.trim() !== '');
    let maxNameLen = 19; // Intestazione "Giocatori"
    ranked.forEach(pair => {
      const len = pair.name ? pair.name.trim().length : 0;
      if (len > maxNameLen) maxNameLen = len;
    });
    const colNameWidth = `${maxNameLen + 2}ch`;

    // 2. Build Header dynamically based on roundsCount (Two-row header for precise column alignment)
    const thead = this.masterTable.querySelector('thead');
    if (thead) {
      let roundColsHtml = '';
      let subHeadersHtml = '';
      for (let r = 0; r < this.state.roundsCount; r++) {
        roundColsHtml += `<th colspan="2" class="round-col-header">Turno ${r + 1}</th>`;
        subHeadersHtml += `
          <th class="sub-header-mp">MP</th>
          <th class="sub-header-vp">VP</th>
        `;
      }

      let prizeTh = '';
      if (showPrizepool) {
        prizeTh = `<th rowspan="2" class="col-prize">${prizeColTitle}</th>`;
      }

      thead.innerHTML = `
        <tr id="master-table-head-row">
          <th rowspan="2" class="col-rank">Pos.</th>
          <th rowspan="2" class="col-name" style="width:${colNameWidth}; max-width:${colNameWidth}; white-space:nowrap;">Giocatori</th>
          <th rowspan="2" class="col-lot" title="Numero identificativo">N°</th>
          ${roundColsHtml}
          <th rowspan="2" class="col-tot-vp">Totale VP</th>
          <th rowspan="2" class="col-tot-mp">Totale MP</th>
          ${prizeTh}
        </tr>
        <tr class="master-table-subhead-row">
          ${subHeadersHtml}
        </tr>
      `;
      this.masterTableHeadRow = document.getElementById('master-table-head-row');
    }

    this.masterTableBody.innerHTML = '';
    const filter = this.state.searchFilter;

    if (ranked.length === 0) {
      const totalCols = 5 + (this.state.roundsCount * 2) + (showPrizepool ? 1 : 0);
      const emptyRow = document.createElement('tr');
      emptyRow.innerHTML = `
        <td colspan="${totalCols}" style="text-align:center; padding:36px 20px; color:var(--text-muted);">
          <div style="font-size:16px; font-weight:600; margin-bottom:6px; color:var(--text-main);">Nessuna coppia registrata</div>
          <p style="font-size:14.5px; margin:0;">Inserisci le coppie dal <strong>Tabellone Iniziale</strong> per visualizzare la classifica.</p>
        </td>
      `;
      this.masterTableBody.appendChild(emptyRow);
      return;
    }

    // Compute prizes map
    const fee = (this.state.settings.entryFeePerPlayer !== undefined)
      ? this.state.settings.entryFeePerPlayer
      : (cfgPrize.entryFeePerPlayer !== undefined ? cfgPrize.entryFeePerPlayer : 2);
    const pcts = this.state.settings.prizePercentages || cfgPrize.percentages || [50, 30, 20, 0, 0];
    const roundingStep = (this.state.settings.prizeRoundingStep !== undefined)
      ? Number(this.state.settings.prizeRoundingStep)
      : (cfgPrize.roundingStep !== undefined ? Number(cfgPrize.roundingStep) : 1);

    const prizepoolResult = showPrizepool
      ? BurracoEngine.calculatePrizepool(ranked.length, fee, pcts, roundingStep)
      : null;

    const prizeMap = {};
    if (prizepoolResult && prizepoolResult.prizes) {
      prizepoolResult.prizes.forEach(p => {
        prizeMap[p.rank] = p.text;
      });
    }

    ranked.forEach((pair, idx) => {
      if (!pair.name || pair.name.trim() === '') return;

      if (filter) {
        const matchesName = pair.name.toLowerCase().includes(filter);
        const matchesLot = String(pair.lotNumber || '').includes(filter);
        if (!matchesName && !matchesLot) return;
      }

      const rank = idx + 1;
      let rankDisplay = `<span class="tabular-nums" style="color:var(--text-muted);">${rank}°</span>`;
      if (rank === 1) rankDisplay = `<span class="rank-badge rank-1">1°</span>`;
      else if (rank === 2) rankDisplay = `<span class="rank-badge rank-2">2°</span>`;
      else if (rank === 3) rankDisplay = `<span class="rank-badge rank-3">3°</span>`;

      let roundCellsHtml = '';
      for (let r = 0; r < this.state.roundsCount; r++) {
        const sc = pair.scores[r] || { mp: null, vp: null };
        const mpText = (sc.mp !== null && sc.mp !== undefined) ? Number(sc.mp).toLocaleString('it-IT') : '<span style="color:#CBD5E1;">—</span>';
        const vpText = (sc.vp !== null && sc.vp !== undefined) ? `<strong style="color:var(--primary); font-size:15.5px;">${sc.vp}</strong>` : '<span style="color:#CBD5E1;">—</span>';

        roundCellsHtml += `
          <td class="col-round-mp">${mpText}</td>
          <td class="col-round-vp">${vpText}</td>
        `;
      }

      let prizeCellHtml = '';
      if (showPrizepool) {
        const pText = prizeMap[rank] || '—';
        const isAwarded = pText !== '—';
        const pStyle = isAwarded
          ? 'font-weight:700; color:#047857; background-color:#F0FDF4; font-size:15px;'
          : 'color:#94A3B8; font-size:14px;';
        prizeCellHtml = `<td class="col-prize" style="text-align:center; ${pStyle}">${pText}</td>`;
      }

      const tr = document.createElement('tr');
      tr.dataset.pairId = pair.id;

      tr.innerHTML = `
        <td class="col-rank">${rankDisplay}</td>
        <td class="col-name" style="width:${colNameWidth}; max-width:${colNameWidth}; white-space:nowrap; color:var(--text-main);">${BurracoUtils.escapeHtml(pair.name)}</td>
        <td class="col-lot"><span class="tabular-nums">${pair.lotNumber || '—'}</span></td>
        ${roundCellsHtml}
        <td class="col-tot-vp" style="text-align:center; font-weight:800; font-size:18px; color:var(--primary); background-color:#EFF6FF;">${pair.totVP}</td>
        <td class="col-tot-mp" style="text-align:center; font-weight:700; font-size:15px; color:var(--text-main); background-color:#F8FAFC;">${pair.totMP.toLocaleString('it-IT')}</td>
        ${prizeCellHtml}
      `;

      this.masterTableBody.appendChild(tr);
    });
  }

  // ==========================================
  // TAB 2: ROUND SCORE INPUT VIEW
  // ==========================================
  renderRoundView() {
    const roundIdx = this.state.activeRoundIndex;
    if (this.roundViewTitle) {
      this.roundViewTitle.textContent = `Inserimento Punteggi - Turno ${roundIdx + 1}`;
    }
    if (this.currentRoundBadge) {
      this.currentRoundBadge.textContent = `Turno ${roundIdx + 1} di ${this.state.roundsCount}`;
    }

    if (this.btnPrevRound) {
      this.btnPrevRound.style.display = roundIdx === 0 ? 'none' : 'inline-flex';
    }
    this.updateNextRoundButtonState(roundIdx);

    if (!this.roundTableBody) return;
    this.roundTableBody.innerHTML = '';

    const engine = (typeof window !== 'undefined' && window.BurracoEngine)
      ? window.BurracoEngine
      : (typeof require !== 'undefined' ? require('./js/engine') : null);

    const validPairs = this.state.pairs.filter(p => p.name && p.name.trim() !== '');

    const showBye = this.isByeActive();

    if (this.thRoundBye) {
      this.thRoundBye.style.display = showBye ? '' : 'none';
    }

    if (validPairs.length === 0) {
      if (this.roundVpCheckBanner) this.roundVpCheckBanner.style.display = 'none';
      if (this.roundTitleCheck) this.roundTitleCheck.style.display = 'none';
      const emptyRow = document.createElement('tr');
      emptyRow.innerHTML = `
        <td colspan="${showBye ? 6 : 5}" style="text-align:center; padding:32px; color:var(--text-muted); font-size:15px;">
          Nessuna coppia registrata. Aggiungi prima le coppie dal Tabellone Iniziale.
        </td>
      `;
      this.roundTableBody.appendChild(emptyRow);
      return;
    }

    const cfg = BurracoExcel._getConfig ? BurracoExcel._getConfig() : (window.BURRACO_CONFIG || {});
    const defaultBye = cfg.defaultByePoints !== undefined ? cfg.defaultByePoints : 12;
    const byePoints = (this.state.settings && this.state.settings.byePoints !== undefined)
      ? Number(this.state.settings.byePoints)
      : defaultBye;
    const defaultByeMp = cfg.defaultByeMatchPoints !== undefined ? cfg.defaultByeMatchPoints : 1200;
    const byeMatchPoints = (this.state.settings && this.state.settings.byeMatchPoints !== undefined)
      ? Number(this.state.settings.byeMatchPoints)
      : defaultByeMp;

    // Genera abbinamenti ai tavoli secondo la rotazione Mitchell
    const mitchellData = engine && engine.getMitchellPairings
      ? engine.getMitchellPairings(validPairs, roundIdx)
      : { tables: [], restingPair: null, orderedPairs: validPairs };

    // Assegna automaticamente i punti di riposo alla coppia designata se non già definiti
    if (mitchellData.restingPair) {
      const restPairInState = this.state.pairs.find(p => p.id === mitchellData.restingPair.id);
      if (restPairInState) {
        if (!restPairInState.scores[roundIdx]) {
          restPairInState.scores[roundIdx] = { mp: null, vp: null };
        }
        const sc = restPairInState.scores[roundIdx];
        const autoByeKey = `${roundIdx}:${restPairInState.id}`;
        if (!this._suppressedAutoBye.has(autoByeKey) && (sc.vp === null || sc.vp === undefined || sc.vp === '')) {
          sc.vp = byePoints;
          if (sc.mp === null || sc.mp === undefined || sc.mp === '') {
            sc.mp = byeMatchPoints;
          }
          this.saveState();
        }
      }
    }

    // Filtro di ricerca per tavolo completo
    const filter = (this.roundSearchFilter || '').trim().toLowerCase();
    const matchesFilter = (p) => {
      if (!p) return false;
      const matchesName = (p.name || '').toLowerCase().includes(filter);
      const matchesLot = String(p.lotNumber || '').includes(filter);
      return matchesName || matchesLot;
    };

    let displayRows = [];

    if (mitchellData.tables && mitchellData.tables.length > 0) {
      mitchellData.tables.forEach(table => {
        const pA = this.state.pairs.find(p => p.id === table.pairA.id) || table.pairA;
        const pB = this.state.pairs.find(p => p.id === table.pairB.id) || table.pairB;

        const tableMatches = !filter || matchesFilter(pA) || matchesFilter(pB);
        if (tableMatches) {
          displayRows.push({
            pair: pA,
            opponentId: pB.id,
            tableNumber: table.tableNumber,
            isTableEnd: false,
            isResting: false
          });
          displayRows.push({
            pair: pB,
            opponentId: pA.id,
            tableNumber: table.tableNumber,
            isTableEnd: true,
            isResting: false
          });
        }
      });

      if (mitchellData.restingPair) {
        const pRest = this.state.pairs.find(p => p.id === mitchellData.restingPair.id) || mitchellData.restingPair;
        if (!filter || matchesFilter(pRest)) {
          displayRows.push({
            pair: pRest,
            opponentId: null,
            tableNumber: null,
            isTableEnd: true,
            isResting: true
          });
        }
      }
    } else {
      displayRows = validPairs.map(p => ({
        pair: p,
        opponentId: null,
        tableNumber: null,
        isTableEnd: false,
        isResting: false
      }));
    }

    if (displayRows.length === 0) {
      const emptyRow = document.createElement('tr');
      emptyRow.innerHTML = `
        <td colspan="${showBye ? 6 : 5}" style="text-align:center; padding:32px; color:var(--text-muted); font-size:15px;">
          Nessuna coppia trovata per "${BurracoUtils.escapeHtml(this.roundSearchFilter)}".
        </td>
      `;
      this.roundTableBody.appendChild(emptyRow);
      this.checkRoundScoreConsistency();
      return;
    }

    displayRows.forEach(({ pair, opponentId, tableNumber, isTableEnd, isResting }) => {
      const sc = pair.scores[roundIdx] || { mp: null, vp: null };
      const mpVal = (sc.mp !== null && sc.mp !== undefined) ? sc.mp : '';
      const vpVal = (sc.vp !== null && sc.vp !== undefined) ? sc.vp : '';
      const isBye = (sc.vp !== null && sc.vp !== undefined && Number(sc.vp) === byePoints);

      const tr = document.createElement('tr');
      if (isTableEnd && !isResting) {
        tr.classList.add('round-table-row-divider');
      }
      if (isResting) {
        tr.classList.add('round-table-resting-row');
      }
      tr.dataset.pairId = pair.id;
      if (opponentId) tr.dataset.opponentId = opponentId;

      let tableNumCellHtml = '';
      if (!isResting) {
        if (!isTableEnd) {
          // Prima riga del tavolo: cella doppia verticale che copre entrambi gli avversari
          tableNumCellHtml = `<td rowspan="2" class="round-table-cell-num">${tableNumber || '—'}</td>`;
        }
        // Seconda riga del tavolo: non inserisce <td> in quanto la cella è già coperta dal rowspan="2"
      } else {
        // Riga del riposo
        tableNumCellHtml = `<td class="round-table-cell-num-resting">—</td>`;
      }

      const byeCellHtml = showBye ? `
        <td class="col-bye">
          <button type="button" 
                  class="btn btn-sm ${isBye ? 'btn-primary btn-bye-active' : 'btn-secondary'} btn-round-bye" 
                  data-pair-id="${pair.id}" 
                  title="${isBye ? 'Riposo attivo (clicca per rimuovere)' : `Assegna riposo (${byePoints} VP / ${byeMatchPoints} MP)`}">
            ${isBye ? '✓ Riposo' : 'Riposo'}
          </button>
        </td>
      ` : '';

      tr.innerHTML = `
        ${tableNumCellHtml}
        <td class="col-lot" style="font-size:16px; font-weight:600;">${pair.lotNumber || '—'}</td>
        <td class="col-name" style="font-size:16px; font-weight:600;">
          ${BurracoUtils.escapeHtml(pair.name)}
          ${isResting ? '<span class="badge" style="margin-left:8px; font-size:12px; background:#FEF3C7; color:#92400E; border:1px solid #F59E0B; padding:2px 6px; border-radius:4px;">In Riposo</span>' : ''}
        </td>
        ${byeCellHtml}
        <td class="col-input">
          <input type="number" inputmode="numeric" class="form-control tabular-nums round-score-input" 
                 data-pair-id="${pair.id}" data-opponent-id="${opponentId || ''}" data-field="mp" value="${mpVal}" 
                 placeholder="es. 1540" style="max-width:145px; font-size:15.5px; padding:8px 12px;">
        </td>
        <td class="col-input">
          <input type="number" inputmode="numeric" step="1" min="0" max="20" class="form-control tabular-nums round-score-input" 
                 data-pair-id="${pair.id}" data-opponent-id="${opponentId || ''}" data-field="vp" value="${vpVal}" 
                 placeholder="es. 14" style="max-width:115px; font-weight:bold; color:var(--primary); font-size:16px; padding:8px 12px;">
        </td>
      `;

      this.roundTableBody.appendChild(tr);
    });

    // Event listeners per il pulsante Riposo
    if (showBye) {
      this.roundTableBody.querySelectorAll('.btn-round-bye').forEach(btn => {
        btn.addEventListener('click', (e) => {
          const pairId = e.currentTarget.dataset.pairId;
          const pair = this.state.pairs.find(p => p.id === pairId);
          if (!pair) return;

          if (!pair.scores[roundIdx]) pair.scores[roundIdx] = { mp: null, vp: null };
          const sc = pair.scores[roundIdx];

          const autoByeKey = `${roundIdx}:${pair.id}`;
          if (sc.vp !== null && sc.vp !== undefined && Number(sc.vp) === byePoints) {
            sc.vp = null;
            sc.mp = null;
            this._suppressedAutoBye.add(autoByeKey);
          } else {
            sc.vp = byePoints;
            sc.mp = byeMatchPoints;
            this._suppressedAutoBye.delete(autoByeKey);
          }

          if (this.state.acknowledgedInvalidRounds) {
            delete this.state.acknowledgedInvalidRounds[roundIdx];
          }
          this.saveState();
          this.renderRoundView();
        });
      });
    }

    // Event listeners for round inputs
    this.roundTableBody.querySelectorAll('.round-score-input').forEach(inp => {
      const handleInputOrChange = (e) => {
        const pairId = e.target.dataset.pairId;
        const opponentId = e.target.dataset.opponentId;
        const field = e.target.dataset.field;
        const pair = this.state.pairs.find(p => p.id === pairId);
        if (!pair) return;

        if (!pair.scores[roundIdx]) pair.scores[roundIdx] = { mp: null, vp: null };
        const rawVal = e.target.value.trim();
        let val = rawVal === '' ? null : Number(rawVal);

        // I singoli punteggi VP non possono superare 20 e devono essere >= 0
        if (field === 'vp' && val !== null && !isNaN(val)) {
          if (val < 0) {
            val = 0;
            e.target.value = 0;
          } else if (val > 20) {
            val = 20;
            e.target.value = 20;
          }
        }

        pair.scores[roundIdx][field] = val;
        if (this.state.acknowledgedInvalidRounds) {
          delete this.state.acknowledgedInvalidRounds[roundIdx];
        }

        // Se è stato inserito un Match Point (MP), controlla se anche l'avversaria ha MP inseriti
        if (field === 'mp' && opponentId) {
          const opponent = this.state.pairs.find(p => p.id === opponentId);
          if (opponent && opponent.scores[roundIdx]) {
            const oppMp = opponent.scores[roundIdx].mp;
            if (val !== null && !isNaN(val) && oppMp !== null && oppMp !== undefined && oppMp !== '' && !isNaN(Number(oppMp))) {
              const resVp = engine && engine.calculateVpFromMp ? engine.calculateVpFromMp(val, oppMp) : null;
              if (resVp) {
                pair.scores[roundIdx].vp = resVp.vpA;
                opponent.scores[roundIdx].vp = resVp.vpB;

                // Aggiorna i campi VP a video
                const pairVpInp = this.roundTableBody.querySelector(`.round-score-input[data-pair-id="${pair.id}"][data-field="vp"]`);
                const oppVpInp = this.roundTableBody.querySelector(`.round-score-input[data-pair-id="${opponent.id}"][data-field="vp"]`);
                if (pairVpInp) pairVpInp.value = resVp.vpA;
                if (oppVpInp) oppVpInp.value = resVp.vpB;
                this.saveState();
              }
            }
          }
        }

        // Se è stato modificato manualmente un Victory Point (VP), autocompleta l'avversaria a (20 - VP)
        if (field === 'vp' && opponentId && val !== null && !isNaN(val)) {
          const opponent = this.state.pairs.find(p => p.id === opponentId);
          if (opponent) {
            if (!opponent.scores[roundIdx]) opponent.scores[roundIdx] = { mp: null, vp: null };
            const compVp = Math.max(0, Math.min(20, 20 - val));
            opponent.scores[roundIdx].vp = compVp;

            const oppVpInp = this.roundTableBody.querySelector(`.round-score-input[data-pair-id="${opponent.id}"][data-field="vp"]`);
            if (oppVpInp) oppVpInp.value = compVp;
            this.saveState();
          }
        }

        if (e.type === 'change') {
          this.saveState();
        }
        this.checkRoundScoreConsistency();
      };

      inp.addEventListener('input', handleInputOrChange);
      inp.addEventListener('change', handleInputOrChange);
    });

    this.checkRoundScoreConsistency();
    this.updateRoundProtectiveOverlay();
  }

  /**
   * Verifica la consistenza della somma punti VP per il turno attivo.
   * Il controllo avviene solamente quando tutte le coppie hanno i VP inseriti.
   */
  checkRoundScoreConsistency() {
    const roundIdx = this.state.activeRoundIndex;
    const status = this.getRoundValidationStatus(roundIdx);

    if (this.roundVpCheckBanner) this.roundVpCheckBanner.style.display = 'none';

    if (status.empty || !status.allFilled) {
      if (this.roundTitleCheck) this.roundTitleCheck.style.display = 'none';
      if (!status.empty) {
        this.updateTabsAndNextButton();
      }
      return;
    }

    if (this.roundTitleCheck) {
      this.roundTitleCheck.style.display = 'inline-block';
      this.roundTitleCheck.textContent = status.valid ? '✅' : '❌';
      this.roundTitleCheck.title = status.message;
    }

    this.updateTabsAndNextButton();
  }

  updateNextRoundButtonState(roundIdx = this.state.activeRoundIndex) {
    if (!this.btnNextRound) return;
    const isLastRound = roundIdx >= this.state.roundsCount - 1;
    this.btnNextRound.style.display = 'inline-flex';
    const nextAccessible = isLastRound
      ? this.areAllRoundsFilled()
      : this.isRoundAccessibleOrFilled(roundIdx + 1);
    this.btnNextRound.textContent = isLastRound ? 'Vai alla Classifica →' : 'Turno Successivo →';
    this.btnNextRound.disabled = !nextAccessible;
    this.btnNextRound.style.opacity = nextAccessible ? '1' : '0.45';
    this.btnNextRound.style.cursor = nextAccessible ? 'pointer' : 'not-allowed';
    if (isLastRound) {
      this.btnNextRound.title = nextAccessible
        ? 'Vai alla classifica finale'
        : `Completa tutti i punteggi del Turno ${roundIdx + 1} per accedere alla classifica`;
    } else {
      this.btnNextRound.title = nextAccessible
        ? 'Vai al turno successivo'
        : `Completa i punteggi del Turno ${roundIdx + 1} prima di procedere`;
    }
  }

  updateTabsAndNextButton() {
    this.renderTabs();
    this.updatePrintButtonState();
    if (this.state.currentTab === 'round') {
      this.updateNextRoundButtonState(this.state.activeRoundIndex);
    }
  }

  // Keyboard navigation inside round table (Excel feel with rowspan support)
  handleRoundTableKeyboard(e) {
    if (!e.target.classList.contains('round-score-input')) return;

    const currentInput = e.target;
    const currentTd = currentInput.closest('td');
    const currentTr = currentInput.closest('tr');
    if (!currentTd || !currentTr) return;

    const tbody = currentTr.parentElement;
    const rows = Array.from(tbody.querySelectorAll('tr'));
    const rowIndex = rows.indexOf(currentTr);
    const field = currentInput.dataset.field;

    let targetInput = null;

    if (e.key === 'ArrowDown' || e.key === 'Enter') {
      e.preventDefault();
      if (rowIndex < rows.length - 1) {
        const nextTr = rows[rowIndex + 1];
        targetInput = nextTr.querySelector(`.round-score-input[data-field="${field}"]`);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (rowIndex > 0) {
        const prevTr = rows[rowIndex - 1];
        targetInput = prevTr.querySelector(`.round-score-input[data-field="${field}"]`);
      }
    } else if (e.key === 'ArrowRight') {
      const isAtEnd = currentInput.selectionStart === currentInput.value.length;
      if (isAtEnd && field === 'mp') {
        targetInput = currentTr.querySelector('.round-score-input[data-field="vp"]');
      }
    } else if (e.key === 'ArrowLeft') {
      const isAtStart = currentInput.selectionStart === 0;
      if (isAtStart && field === 'vp') {
        targetInput = currentTr.querySelector('.round-score-input[data-field="mp"]');
      }
    }

    if (targetInput) {
      targetInput.focus();
      targetInput.select();
    }
  }

  // ==========================================
  // PODIUM & CEREMONY VIEW
  // ==========================================
  renderPodium() {
    const ranked = this.getRankedPairs();

    // 1st Place (Gold)
    const p1 = ranked[0];
    const t1 = document.getElementById('pillar-team-1');
    const s1 = document.getElementById('pillar-score-1');
    if (t1) t1.textContent = p1 ? p1.name : '—';
    if (s1) s1.textContent = p1 ? `${p1.totVP} VP (${p1.totMP.toLocaleString('it-IT')} MP)` : '0 VP';

    // 2nd Place (Silver)
    const p2 = ranked[1];
    const t2 = document.getElementById('pillar-team-2');
    const s2 = document.getElementById('pillar-score-2');
    if (t2) t2.textContent = p2 ? p2.name : '—';
    if (s2) s2.textContent = p2 ? `${p2.totVP} VP (${p2.totMP.toLocaleString('it-IT')} MP)` : '0 VP';

    // 3rd Place (Bronze)
    const p3 = ranked[2];
    const t3 = document.getElementById('pillar-team-3');
    const s3 = document.getElementById('pillar-score-3');
    if (t3) t3.textContent = p3 ? p3.name : '—';
    if (s3) s3.textContent = p3 ? `${p3.totVP} VP (${p3.totMP.toLocaleString('it-IT')} MP)` : '0 VP';

    // Honorable mentions (4th and 5th)
    const honorableGrid = document.getElementById('honorable-grid');
    if (honorableGrid) {
      honorableGrid.innerHTML = '';
      for (let i = 3; i < Math.min(5, ranked.length); i++) {
        const p = ranked[i];
        const card = document.createElement('div');
        card.className = 'honorable-card';
        card.innerHTML = `
          <span class="honorable-rank">${i + 1}°</span>
          <span class="honorable-name">${BurracoUtils.escapeHtml(p.name)}</span>
          <span class="honorable-score">${p.totVP} VP (${p.totMP.toLocaleString('it-IT')} MP)</span>
        `;
        honorableGrid.appendChild(card);
      }
    }
  }

  // ==========================================
  // ROUND MANAGEMENT (ADD / REMOVE ROUNDS)
  // ==========================================
  setRoundsCount(newCount) {
    if (newCount === this.state.roundsCount || isNaN(newCount)) return;
    if (newCount < 1) {
      this.showFeedbackModal({
        title: 'Turni Non Validi',
        message: 'Il torneo deve avere almeno 1 turno.',
        icon: '⚠️'
      });
      if (this.settingRoundsCount) this.settingRoundsCount.value = this.state.roundsCount;
      return;
    }

    if (newCount < this.state.roundsCount) {
      let hasData = false;
      for (let r = newCount; r < this.state.roundsCount; r++) {
        if (this.state.pairs.some(p => p.scores[r] && (p.scores[r].vp !== null || p.scores[r].mp !== null))) {
          hasData = true;
          break;
        }
      }

      if (hasData) {
        this.showConfirmModal({
          title: 'Riduzione Turni',
          message: `Riducendo i turni a ${newCount}, i punteggi dei turni successivi andranno persi.`,
          detail: 'Sei sicuro di voler procedere con l\'eliminazione dei turni eccedenti?',
          confirmText: 'Riduci Turni',
          confirmClass: 'btn-danger',
          onConfirm: () => {
            this.applySetRoundsCount(newCount);
          },
          onCancel: () => {
            if (this.settingRoundsCount) this.settingRoundsCount.value = this.state.roundsCount;
          }
        });
        return;
      }
    }

    this.applySetRoundsCount(newCount);
  }

  applySetRoundsCount(newCount) {
    if (newCount < this.state.roundsCount) {
      this.state.pairs.forEach(p => {
        if (p.scores.length > newCount) {
          p.scores = p.scores.slice(0, newCount);
        }
      });
    } else {
      this.state.pairs.forEach(p => {
        while (p.scores.length < newCount) {
          p.scores.push({ mp: null, vp: null });
        }
      });
    }

    this.state.roundsCount = newCount;
    if (this.state.activeRoundIndex >= newCount) {
      this.state.activeRoundIndex = newCount - 1;
    }

    this.saveState();
    this.render();
  }

  // ==========================================
  // LOTTERY & DRAW SYSTEM
  // ==========================================
  runRandomLottery() {
    if (this.state.registrationConfirmed) {
      this.showFeedbackModal({
        title: 'Iscrizioni Confermate',
        message: 'Le iscrizioni sono confermate. Riapri le iscrizioni prima di effettuare un nuovo sorteggio.',
        icon: '🔒'
      });
      return;
    }
    this.removeEmptyPairs();
    const count = this.state.pairs.length;
    if (count === 0) {
      this.saveState();
      this.render();
      this.showFeedbackModal({
        title: 'Nessuna Coppia',
        message: 'Nessuna coppia registrata.',
        icon: '⚠️'
      });
      return;
    }

    this.showConfirmModal({
      title: 'Estrazione a Sorte',
      message: `Vuoi estrarre a sorte i numeri identificativi (1..${count}) per tutte le coppie?`,
      detail: 'I numeri di sorteggio esistenti verranno rimescolati casualmente.',
      confirmText: 'Estrai a Sorte',
      confirmClass: 'btn-primary',
      onConfirm: () => {
        BurracoEngine.assignRandomLots(this.state.pairs);
        console.info(`Sorteggio casuale eseguito (${this.state.pairs.length} coppie)`);
        this.saveState();
        this.render();
        this.closeModal('modalLottery');
      }
    });
  }

  runSequentialLottery() {
    if (this.state.registrationConfirmed) {
      this.showFeedbackModal({
        title: 'Iscrizioni Confermate',
        message: 'Le iscrizioni sono confermate. Riapri le iscrizioni prima di assegnare numeri sequenziali.',
        icon: '🔒'
      });
      return;
    }
    this.removeEmptyPairs();
    if (this.state.pairs.length === 0) {
      this.saveState();
      this.render();
      this.showFeedbackModal({
        title: 'Nessuna Coppia',
        message: 'Nessuna coppia registrata.',
        icon: '⚠️'
      });
      return;
    }
    BurracoEngine.assignSequentialLots(this.state.pairs);
    this.saveState();
    this.render();
    this.closeModal('modalLottery');
  }


  // ==========================================
  // EXCEL & PRINT
  // ==========================================
  exportExcel() {
    console.info('Esportazione Excel avviata');
    BurracoExcel.exportToExcel(this.state, this.getRankedPairs(), (res) => {
      if (res && res.success) {
        if (res.path) {
          this.showFeedbackModal({
            title: 'Excel Esportato',
            message: 'Classifica esportata con successo!',
            detail: `File salvato in: ${res.path}`,
            icon: '📊'
          });
        } else {
          this.showFeedbackModal({
            title: 'Excel Esportato',
            message: 'Classifica esportata con successo!',
            detail: `File scaricato: ${res.fileName}`,
            icon: '📊'
          });
        }
      } else if (res && res.error) {
        this.showFeedbackModal({
          title: 'Errore Export Excel',
          message: res.error,
          icon: '❌'
        });
      }
    });
  }

  updatePrintButtonState() {
    if (!this.btnPrint) return;
    const areAllComplete = this.areAllRoundsFilled();

    this.btnPrint.disabled = !areAllComplete;
    this.btnPrint.style.opacity = areAllComplete ? '1' : '0.42';
    this.btnPrint.style.cursor = areAllComplete ? 'pointer' : 'not-allowed';
    this.btnPrint.title = areAllComplete
      ? 'Salva e copia immagine della classifica per WhatsApp'
      : 'Disponibile al termine di tutti i turni del torneo';
  }

  exportLeaderboardImage() {
    if (!this.areAllRoundsFilled()) {
      this.showFeedbackModal({
        title: 'Classifica Non Conclusa',
        message: 'L\'immagine della classifica può essere salvata solo al termine di tutti i turni del torneo.',
        icon: '🔒'
      });
      return;
    }

    console.info('Esportazione immagine classifica avviata');
    BurracoExcel.exportLeaderboardImage(this.state, this.getRankedPairs(), (res) => {
      if (res && res.success) {
        this.showExportImageModal(res);
      } else if (res && res.error) {
        this.showFeedbackModal({
          title: 'Esportazione Immagine',
          message: res.error,
          icon: '⚠️'
        });
      }
    });
  }

  showExportImageModal({ blob, fileName, copiedToClipboard, isIOS }) {
    if (this.currentExportBlobUrl) {
      URL.revokeObjectURL(this.currentExportBlobUrl);
      this.currentExportBlobUrl = null;
    }
    this.currentExportBlob = blob;
    this.currentExportFileName = fileName;
    this.currentExportBlobUrl = URL.createObjectURL(blob);

    if (this.exportPreviewImg) {
      this.exportPreviewImg.src = this.currentExportBlobUrl;
    }
    if (this.exportModalFilename) {
      this.exportModalFilename.textContent = fileName;
    }

    const canNativeShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

    if (isIOS) {
      if (this.exportStatusTitle) this.exportStatusTitle.textContent = 'Classifica Pronta!';
      if (this.exportStatusDesc) this.exportStatusDesc.textContent = "Tocca 'Condividi / Salva' per inviarla su WhatsApp o salvarla nelle Foto del tuo iPad.";
      if (this.instructionClipboard) this.instructionClipboard.style.display = 'none';
      if (this.instructionDownload) this.instructionDownload.style.display = 'none';
      if (this.instructionIos) this.instructionIos.style.display = 'flex';
      if (this.btnShareImage) this.btnShareImage.style.display = 'inline-flex';
      if (this.btnCopyImageAgain) this.btnCopyImageAgain.style.display = 'none';
    } else if (copiedToClipboard) {
      if (this.exportStatusDesc) this.exportStatusDesc.textContent = "L'immagine è stata copiata negli appunti e scaricata sul tuo computer.";
      if (this.instructionClipboard) this.instructionClipboard.style.display = 'flex';
      if (this.instructionDownload) this.instructionDownload.style.display = 'flex';
      if (this.instructionIos) this.instructionIos.style.display = 'none';
      if (this.btnShareImage) this.btnShareImage.style.display = canNativeShare ? 'inline-flex' : 'none';
      if (this.btnCopyImageAgain) this.btnCopyImageAgain.style.display = 'inline-flex';
    } else {
      if (this.exportStatusTitle) this.exportStatusTitle.textContent = 'Immagine Scaricata!';
      if (this.exportStatusDesc) this.exportStatusDesc.textContent = "Il file PNG è pronto: puoi allegarlo direttamente su WhatsApp dalla cartella Download.";
      if (this.instructionClipboard) this.instructionClipboard.style.display = 'none';
      if (this.instructionDownload) this.instructionDownload.style.display = 'flex';
      if (this.instructionIos) this.instructionIos.style.display = 'none';
      if (this.btnShareImage) this.btnShareImage.style.display = canNativeShare ? 'inline-flex' : 'none';
      if (this.btnCopyImageAgain) this.btnCopyImageAgain.style.display = 'none';
    }

    this.openModal('modalExportImage');
  }

  // ==========================================
  // NEW EVENING / TOURNAMENT
  // ==========================================
  startNewEvening() {
    BurracoStorage.startNewEvening(this.state);
    console.info(`Nuova serata avviata (${this.state.currentGiornataKey})`);
    if (this.state.settings) {
      delete this.state.settings.showByeManual;
    }
    this.render();
    this.closeModal('modalNewTournament');
  }

  // ==========================================
  // MODAL HELPERS
  // ==========================================
  changeEveningDate(isoDate) {
    const match = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return;

    const yy = match[1].slice(-2);
    const mm = match[2];
    const dd = match[3];
    const newKey = `serata_${dd}${mm}${yy}`;
    const oldKey = this.state.currentGiornataKey;

    if (newKey === oldKey) {
      this.closeModal('modalEditDate');
      return;
    }

    if (this.state.allGiornate && this.state.allGiornate[newKey]) {
      this.closeModal('modalEditDate');
      this.showFeedbackModal({
        title: 'Data già presente',
        message: `Esiste già una serata salvata per il ${dd}/${mm}/20${yy}. Scegli un'altra data o caricala da Impostazioni → Seleziona Serata.`,
        icon: '⚠️'
      });
      return;
    }

    if (!this.state.allGiornate) {
      this.state.allGiornate = {};
    }
    const existingData = (oldKey && this.state.allGiornate[oldKey])
      ? this.state.allGiornate[oldKey]
      : { roundsCount: this.state.roundsCount, pairs: this.state.pairs };

    this.state.allGiornate[newKey] = existingData;
    if (oldKey && oldKey !== newKey) {
      delete this.state.allGiornate[oldKey];
    }
    this.state.currentGiornataKey = newKey;
    console.info(`Data serata modificata: ${oldKey} -> ${newKey}`);

    this.saveState();
    this.render();
    this.closeModal('modalEditDate');
  }

  async renderDevLogsModal() {
    const out = document.getElementById('dev-logs-output');
    if (!out) return;

    const jsLogs = Array.isArray(window.__burracoLogs) ? [...window.__burracoLogs] : [];
    let pyLogs = [];
    if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.get_logs === 'function') {
      try {
        const res = await window.pywebview.api.get_logs();
        if (Array.isArray(res)) pyLogs = res;
      } catch { /* ignore */ }
    }

    const lines = [...pyLogs, ...jsLogs];
    out.textContent = lines.length > 0 ? lines.join('\n') : 'Nessun log registrato in questa sessione.';
    out.scrollTop = out.scrollHeight;
  }

  openModal(modalKey) {
    if (modalKey === 'modalSettings') {
      this.syncSettingsUI();
    }
    if (modalKey === 'modalLottery') {
      if (this.state.registrationConfirmed) {
        this.showFeedbackModal({
          title: 'Iscrizioni Confermate',
          message: 'Le iscrizioni sono confermate. Clicca su "Riapri Iscrizioni" per modificare o estrarre nuovi numeri.',
          icon: '🔒'
        });
        return;
      }
      const countEl = document.getElementById('lottery-total-count');
      if (countEl) {
        const activeCount = this.state.pairs.filter(p => p.name && p.name.trim() !== '').length;
        countEl.textContent = activeCount || this.state.pairs.length;
      }
    }
    if (modalKey === 'modalNewTournament') {
      const label = document.getElementById('modal-new-date-label');
      if (label) {
        const d = new Date();
        const dd = String(d.getDate()).padStart(2, '0');
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const yy = String(d.getFullYear()).slice(-2);
        label.textContent = `${dd}/${mm}/${yy}`;
      }
    }
    if (modalKey === 'modalCustomConfig') {
      const savedConfig = (this.state && this.state.config) || {};
      const nameInput = document.getElementById('config-input-tournament-name');
      if (nameInput) {
        nameInput.value = savedConfig.appTitle || '';
        setTimeout(() => nameInput.focus(), 60);
      }
    }
    if (modalKey === 'modalSelectEvening') {
      this.renderEveningsList();
    }
    if (modalKey === 'modalPrizepoolInfo') {
      this.renderPrizepoolInfoModal();
    }
    if (modalKey === 'modalDevLogs') {
      this.renderDevLogsModal();
    }
    if (modalKey === 'modalEditDate' && this.inputEditDate) {
      const m = (this.state.currentGiornataKey || '').match(/^serata_(\d{2})(\d{2})(\d{2})/);
      if (m) {
        this.inputEditDate.value = `20${m[3]}-${m[2]}-${m[1]}`;
      } else {
        const d = new Date();
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        this.inputEditDate.value = `${yyyy}-${mm}-${dd}`;
      }
    }
    if (this[modalKey]) {
      this[modalKey].classList.add('active');
    }
  }

  closeModal(modalKey) {
    if (this[modalKey]) {
      this[modalKey].classList.remove('active');
    }
  }

  showFeedbackModal({ title = 'Notifica', message = '', detail = '', icon = 'ℹ️' } = {}) {
    const iconEl = document.getElementById('feedback-modal-icon');
    const titleEl = document.getElementById('feedback-modal-title');
    const messageEl = document.getElementById('feedback-modal-message');
    const detailEl = document.getElementById('feedback-modal-detail');

    if (iconEl) iconEl.textContent = icon;
    if (titleEl) titleEl.textContent = title;
    if (messageEl) messageEl.textContent = message;

    if (detailEl) {
      if (detail) {
        detailEl.textContent = detail;
        detailEl.style.display = 'block';
      } else {
        detailEl.textContent = '';
        detailEl.style.display = 'none';
      }
    }

    this.openModal('modalFeedback');
  }

  showConfirmModal({ title = 'Conferma Operazione', message = '', detail = '', confirmText = 'Conferma', cancelText = 'Annulla', confirmClass = 'btn-primary', onConfirm, onCancel } = {}) {
    const titleEl = document.getElementById('confirm-action-title');
    const msgEl = document.getElementById('confirm-action-message');
    const detailEl = document.getElementById('confirm-action-detail');
    const confirmBtn = document.getElementById('btn-confirm-action');
    const cancelBtn = document.getElementById('btn-cancel-action');
    const closeBtn = document.getElementById('close-confirm-action-modal');

    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message;
    if (cancelBtn) cancelBtn.textContent = cancelText;
    if (detailEl) {
      if (detail) {
        detailEl.textContent = detail;
        detailEl.style.display = 'block';
      } else {
        detailEl.textContent = '';
        detailEl.style.display = 'none';
      }
    }

    if (confirmBtn) {
      confirmBtn.className = `btn ${confirmClass}`;
      confirmBtn.textContent = confirmText;
      confirmBtn.onclick = () => {
        this.closeModal('modalConfirmAction');
        if (typeof onConfirm === 'function') onConfirm();
      };
    }

    const handleCancel = () => {
      this.closeModal('modalConfirmAction');
      if (typeof onCancel === 'function') onCancel();
    };

    if (cancelBtn) cancelBtn.onclick = handleCancel;
    if (closeBtn) closeBtn.onclick = handleCancel;

    this.openModal('modalConfirmAction');
  }

  saveCustomConfig() {
    const nameInput = document.getElementById('config-input-tournament-name');
    const name = nameInput ? nameInput.value.trim() : '';

    if (!name) {
      this.showFeedbackModal({
        title: 'Campo Obbligatorio',
        message: 'Inserisci un nome per il torneo o circolo prima di salvare.',
        icon: '⚠️'
      });
      return;
    }

    const appTitle = name;
    const directoryName = 'BurracoPunti';

    const cfg = typeof window !== 'undefined' && window.BURRACO_CONFIG ? window.BURRACO_CONFIG : {};
    cfg.appTitle = appTitle;
    if (!cfg.storage) cfg.storage = {};
    cfg.storage.directoryName = directoryName;
    cfg.saveDirectory = directoryName;

    this.state.config = {
      appTitle,
      directoryName
    };

    this.state.title = appTitle;
    if (this.titleInput) this.titleInput.value = appTitle;

    this.applyConfig();
    this.render();
    this.saveState();
    this.closeModal('modalCustomConfig');
    this.showFeedbackModal({
      title: 'Nome Aggiornato',
      message: 'Nome del torneo aggiornato con successo!',
      detail: `Nuovo titolo: "${appTitle}"`,
      icon: '✅'
    });
  }

  renderEveningsList() {
    const container = document.getElementById('evenings-list-container');
    if (!container) return;
    const evenings = BurracoStorage.getSavedEvenings(this.state);
    if (!evenings || evenings.length === 0) {
      container.innerHTML = `
        <div style="text-align: center; padding: 30px 10px; color: var(--text-muted); font-size: 14.5px;">
          Nessuna serata trovata in memoria.
        </div>
      `;
      return;
    }

    container.innerHTML = evenings.map(ev => {
      const activeBadge = ev.isActive
        ? `<span class="badge-evening-active">Attiva</span>`
        : '';
      const actionBtn = ev.isActive
        ? `<button type="button" class="btn btn-secondary btn-sm" disabled style="opacity: 0.6; cursor: default;">In Uso</button>`
        : `<button type="button" class="btn btn-primary btn-sm btn-load-evening" data-key="${ev.key}">
             <span class="btn-icon">📂</span> Carica
           </button>`;

      return `
        <div class="evening-card ${ev.isActive ? 'active' : ''}">
          <div style="display: flex; flex-direction: column; gap: 4px;">
            <div style="display: flex; align-items: center; gap: 8px;">
              <span style="font-weight: 700; font-size: 15px; color: var(--text-main);">Serata del ${ev.dateLabel}</span>
              ${activeBadge}
            </div>
            <div style="font-size: 13px; color: var(--text-muted); display: flex; gap: 12px;">
              <span>👥 <strong>${ev.pairsCount}</strong> coppie</span>
              <span>🎯 <strong>${ev.roundsCount}</strong> turni</span>
            </div>
          </div>
          <div>
            ${actionBtn}
          </div>
        </div>
      `;
    }).join('');

    container.querySelectorAll('.btn-load-evening').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const key = e.currentTarget.dataset.key;
        if (key) {
          this.pendingLoadEveningKey = key;
          const labelEl = document.getElementById('confirm-load-evening-date');
          if (labelEl) {
            labelEl.textContent = BurracoUtils.formatGiornataLabel(key);
          }
          this.openModal('modalConfirmLoadEvening');
        }
      });
    });
  }

  loadEvening(key) {
    const updated = BurracoStorage.loadEvening(this.state, key);
    if (updated) {
      console.info(`Serata caricata: ${key}`);
      if (this.titleInput) this.titleInput.value = this.state.title;
      this.syncSettingsUI();
      this.render();
      this.closeModal('modalSelectEvening');
      this.closeModal('modalSettings');
      const dateText = BurracoUtils.formatGiornataLabel(key);
      this.showFeedbackModal({
        title: 'Serata Caricata',
        message: `Serata del ${dateText} caricata con successo!`,
        icon: '📅'
      });
    }
  }
}

// Instantiate on DOM ready
document.addEventListener('DOMContentLoaded', () => {
  window.app = new BurracoApp();
});
