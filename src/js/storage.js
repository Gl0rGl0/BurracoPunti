/**
 * BURRACO - TOURNAMENT PERSISTENCE & STORAGE MANAGER
 * Multi-day tournament state management, localStorage sync, and PyWebView disk bridge.
 */

const BurracoStorage = {
  _getConfig() {
    if (typeof window !== 'undefined' && window.BURRACO_CONFIG) return window.BURRACO_CONFIG;
    try { return require('./config'); } catch(e) { return {}; }
  },

  getDefaultState() {
    const utils = typeof window !== 'undefined' ? window.BurracoUtils : require('./utils');
    const cfg = this._getConfig();
    const defaultTodayKey = `serata_${utils.getDateGGMMAA()}`;
    const defaultRounds = utils.DEFAULT_ROUNDS || cfg.defaultRounds || 4;
    const defaultTitle = cfg.appTitle || 'Burraco Punti';
    const defaultSettings = cfg.defaultSettings || { showExtraction: false, showPodium: false, showPrizepool: false, showBye: true, showScoreWarning: true };

    const demoPairs = (cfg && cfg.loadDemoPairs) ? [
      { id: 'p1', lotNumber: 1, name: 'Pietro - Paolo', scores: [{ mp: 1540, vp: 14 }, { mp: 980, vp: 11 }, { mp: 1200, vp: 13 }, { mp: null, vp: null }] },
      { id: 'p2', lotNumber: 2, name: 'Anna - Marco', scores: [{ mp: 620, vp: 6 }, { mp: 1420, vp: 16 }, { mp: 850, vp: 9 }, { mp: null, vp: null }] },
      { id: 'p3', lotNumber: 3, name: 'Giovanni - Luca', scores: [{ mp: 1810, vp: 11 }, { mp: 750, vp: 8 }, { mp: 1650, vp: 15 }, { mp: null, vp: null }] },
      { id: 'p4', lotNumber: 4, name: 'Maria - Elena', scores: [{ mp: 890, vp: 9 }, { mp: 1310, vp: 14 }, { mp: 1100, vp: 12 }, { mp: null, vp: null }] }
    ] : [];

    return {
      title: defaultTitle,
      config: null,
      currentGiornataKey: defaultTodayKey,
      allGiornate: {
        [defaultTodayKey]: {
          roundsCount: defaultRounds,
          pairs: [...demoPairs]
        }
      },
      roundsCount: defaultRounds,
      settings: { ...defaultSettings },
      currentTab: 'initial', // 'initial' | 'round' | 'master' | 'podium'
      activeRoundIndex: 0,
      registrationConfirmed: false,
      highestRoundReached: 0,
      unlockedRounds: {},
      searchFilter: '',
      initialSearchFilter: '',
      pairs: [...demoPairs]
    };
  },

  hasStoredConfig(state) {
    if (!state) return false;
    const cfg = state.config;
    if (!cfg || typeof cfg !== 'object') return false;
    return Boolean(cfg.appTitle);
  },

  parseLoadedData(data) {
    if (!data || typeof data !== 'object') return null;

    const utils = typeof window !== 'undefined' ? window.BurracoUtils : require('./utils');
    const cfg = this._getConfig();
    const defaultTitle = cfg.appTitle || 'Burraco Punti';
    const title = (!data.title || data.title === 'Torneo di Burraco') ? defaultTitle : data.title;

    // Retrieve existing settings from localStorage if data doesn't provide them
    let savedSettings = null;
    try {
      if (typeof localStorage !== 'undefined') {
        const local = localStorage.getItem(utils.STORAGE_KEY);
        if (local) {
          const parsedLocal = JSON.parse(local);
          if (parsedLocal && parsedLocal.settings) savedSettings = parsedLocal.settings;
        }
      }
    } catch (e) {}

    const defaultSettings = cfg.defaultSettings || { showExtraction: false, showPodium: false, showPrizepool: false, showBye: true };
    const settings = {
      ...defaultSettings,
      ...(savedSettings || {}),
      ...(data.settings || {})
    };

    // Search for all keys starting with serata_ at root level OR inside allGiornate
    const candidateKeys = new Set([
      ...Object.keys(data).filter(k => /^serata_/i.test(k)),
      ...(data.allGiornate && typeof data.allGiornate === 'object'
        ? Object.keys(data.allGiornate).filter(k => /^serata_/i.test(k))
        : [])
    ]);

    if (data.currentGiornataKey && /^serata_/i.test(data.currentGiornataKey)) {
      candidateKeys.add(data.currentGiornataKey);
    }

    const allGiornate = {};
    candidateKeys.forEach(k => {
      allGiornate[k] = data[k] || (data.allGiornate && data.allGiornate[k]) || {};
    });

    const giornataKeys = Array.from(candidateKeys)
      .sort((a, b) => utils.parseSortKey(a).localeCompare(utils.parseSortKey(b)));

    // Se per effetto del cambio data a mezzanotte è stata creata una chiave duplicata non archiviata
    if (giornataKeys.length > 1) {
      const lastKey = giornataKeys[giornataKeys.length - 1];
      const prevKey = giornataKeys[giornataKeys.length - 2];
      const lastG = allGiornate[lastKey];
      const prevG = allGiornate[prevKey];
      if (prevG && prevG.checked !== true && lastG && lastG.checked !== true) {
        delete allGiornate[lastKey];
        candidateKeys.delete(lastKey);
        giornataKeys.pop();
        if (data.currentGiornataKey === lastKey) {
          data.currentGiornataKey = prevKey;
        }
      }
    }

    const configData = (data.config && typeof data.config === 'object') ? data.config : null;
    if (configData && typeof window !== 'undefined' && window.BURRACO_CONFIG) {
      if (configData.appTitle) {
        window.BURRACO_CONFIG.appTitle = configData.appTitle;
      }
      if (configData.directoryName) {
        if (!window.BURRACO_CONFIG.storage) window.BURRACO_CONFIG.storage = {};
        window.BURRACO_CONFIG.storage.directoryName = configData.directoryName;
        window.BURRACO_CONFIG.saveDirectory = configData.directoryName;
      }
    }

    if (giornataKeys.length > 0) {
      // Target active key: if data specified one and exists, use it; otherwise use last chronological
      let activeKey = data.currentGiornataKey;
      if (!activeKey || !allGiornate[activeKey]) {
        activeKey = giornataKeys[giornataKeys.length - 1];
      }

      const activeG = allGiornate[activeKey] || {};
      const pairs = (Array.isArray(data.pairs) && data.pairs.length > 0)
        ? data.pairs
        : (Array.isArray(activeG.pairs) ? activeG.pairs : []);
      const roundsCount = activeG.roundsCount || data.roundsCount || utils.DEFAULT_ROUNDS;

      if (!activeG.pairs) activeG.pairs = pairs;
      if (!activeG.roundsCount) activeG.roundsCount = roundsCount;
      allGiornate[activeKey] = activeG;

      const hasAnyScores = pairs.some(p => p && Array.isArray(p.scores) && p.scores.some(s => s && (s.vp !== null && s.vp !== undefined && s.vp !== '' || s.mp !== null && s.mp !== undefined && s.mp !== '')));
      const registrationConfirmed = (data.registrationConfirmed !== undefined)
        ? Boolean(data.registrationConfirmed)
        : (activeG.registrationConfirmed !== undefined ? Boolean(activeG.registrationConfirmed) : hasAnyScores);
      const unlockedRounds = (data.unlockedRounds && typeof data.unlockedRounds === 'object')
        ? data.unlockedRounds
        : (activeG.unlockedRounds && typeof activeG.unlockedRounds === 'object' ? activeG.unlockedRounds : {});

      const highestRoundReached = (data.highestRoundReached !== undefined)
        ? Number(data.highestRoundReached)
        : (activeG.highestRoundReached !== undefined ? Number(activeG.highestRoundReached) : 0);

      return {
        title,
        settings,
        config: configData,
        currentGiornataKey: activeKey,
        allGiornate,
        roundsCount,
        pairs,
        registrationConfirmed,
        highestRoundReached,
        unlockedRounds,
        currentTab: data.currentTab || 'initial',
        activeRoundIndex: data.activeRoundIndex || 0,
        searchFilter: '',
        initialSearchFilter: ''
      };
    } else if (Array.isArray(data.pairs)) {
      // Legacy format migration: preserve data.currentGiornataKey if already set
      const todayKey = data.currentGiornataKey || `serata_${utils.getDateGGMMAA()}`;
      const roundsCount = data.roundsCount || utils.DEFAULT_ROUNDS;
      const hasAnyScores = data.pairs.some(p => p && Array.isArray(p.scores) && p.scores.some(s => s && (s.vp !== null && s.vp !== undefined && s.vp !== '' || s.mp !== null && s.mp !== undefined && s.mp !== '')));
      const registrationConfirmed = (data.registrationConfirmed !== undefined) ? Boolean(data.registrationConfirmed) : hasAnyScores;
      allGiornate[todayKey] = {
        roundsCount,
        pairs: data.pairs,
        registrationConfirmed
      };
      return {
        title,
        settings,
        config: configData,
        currentGiornataKey: todayKey,
        allGiornate,
        roundsCount,
        pairs: data.pairs,
        registrationConfirmed,
        unlockedRounds: data.unlockedRounds || {},
        currentTab: data.currentTab || 'initial',
        activeRoundIndex: data.activeRoundIndex || 0,
        searchFilter: '',
        initialSearchFilter: ''
      };
    }

    return null;
  },

  loadState() {
    const utils = typeof window !== 'undefined' ? window.BurracoUtils : require('./utils');
    try {
      const saved = localStorage.getItem(utils.STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        const state = this.parseLoadedData(parsed);
        if (state) return state;
      }
    } catch (e) {
      console.warn('Errore lettura localStorage:', e);
    }
    return this.getDefaultState();
  },

  /**
   * Arricchisce ciascuna coppia con la posizione finale (rank) e la vincita di coppia (prize).
   */
  enrichPairsWithStats(pairs, roundsCount, settings = {}) {
    if (!Array.isArray(pairs) || pairs.length === 0) return pairs;
    const engine = typeof window !== 'undefined' ? window.BurracoEngine : require('./engine');
    const utils = typeof window !== 'undefined' ? window.BurracoUtils : require('./utils');
    const cfg = typeof window !== 'undefined' && window.BURRACO_CONFIG 
      ? window.BURRACO_CONFIG 
      : (function() { try { return require('./config'); } catch(e) { return {}; } })();

    const cfgPrize = (cfg && cfg.prizepool) || {};
    const fee = (settings && settings.entryFeePerPlayer !== undefined)
      ? Number(settings.entryFeePerPlayer)
      : (cfgPrize.entryFeePerPlayer !== undefined ? Number(cfgPrize.entryFeePerPlayer) : 2);
    const pcts = (settings && settings.prizePercentages) || cfgPrize.percentages || [50, 30, 20, 0, 0];
    const roundingStep = (settings && settings.prizeRoundingStep !== undefined)
      ? settings.prizeRoundingStep
      : (cfgPrize.roundingStep !== undefined ? cfgPrize.roundingStep : 1);

    const rCount = roundsCount || (utils && utils.DEFAULT_ROUNDS) || 4;
    const ranked = engine.getRankedPairs(pairs, rCount);
    const validCount = ranked.length;
    const prizepool = engine.calculatePrizepool(validCount, fee, pcts, roundingStep);

    const prizeByRank = {};
    if (prizepool && Array.isArray(prizepool.prizes)) {
      prizepool.prizes.forEach(p => {
        prizeByRank[p.rank] = p.teamPrize;
      });
    }

    const rankMap = new Map();
    ranked.forEach((p, idx) => {
      const rank = idx + 1;
      const prize = prizeByRank[rank] !== undefined ? prizeByRank[rank] : 0;
      rankMap.set(p.id, { rank, prize });
    });

    return pairs.map(p => {
      const stats = rankMap.get(p.id);
      return {
        id: p.id,
        lotNumber: p.lotNumber,
        name: p.name,
        paid1: !!p.paid1,
        paid2: !!p.paid2,
        rank: stats ? stats.rank : null,
        prize: stats ? stats.prize : 0,
        scores: p.scores
      };
    });
  },

  _persistLocalAndSerialize(state) {
    const utils = typeof window !== 'undefined' ? window.BurracoUtils : require('./utils');
      if (!state.allGiornate) {
        state.allGiornate = {};
      }
      const curKey = state.currentGiornataKey || `serata_${utils.getDateGGMMAA()}`;
      state.currentGiornataKey = curKey;
      state.allGiornate[curKey] = {
        roundsCount: state.roundsCount,
        pairs: state.pairs
      };

      // File structure: "title" is the only unique root key, followed by incremental date blocks
      const fileData = {
        title: state.title
      };

      if (state.config) {
        fileData.config = state.config;
      }

      const sortedKeys = Object.keys(state.allGiornate)
        .filter(k => /^serata_/i.test(k))
        .sort((a, b) => utils.parseSortKey(a).localeCompare(utils.parseSortKey(b)));

      sortedKeys.forEach(k => {
        const ev = state.allGiornate[k];
        if (ev && Array.isArray(ev.pairs) && ev.pairs.length > 0) {
          const needsEnrich = (k === curKey) || (ev.pairs[0] && ev.pairs[0].rank === undefined);
          fileData[k] = {
            ...ev,
            pairs: needsEnrich
              ? this.enrichPairsWithStats(ev.pairs, ev.roundsCount || state.roundsCount, state.settings)
              : ev.pairs
          };
        } else {
          fileData[k] = ev;
        }
      });

      // Indented incremental JSON structure
      const prettyJson = JSON.stringify(fileData, null, 2);

      // In localStorage save current full state for fast browser resumption
      const localState = {
        ...state,
        allGiornate: state.allGiornate
      };
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(utils.STORAGE_KEY, JSON.stringify(localState));
      }

      return prettyJson;
  },

  saveState(state) {
    try {
      const prettyJson = this._persistLocalAndSerialize(state);

      // If PyWebView API is present, persist formatted JSON directly to statistiche_tornei.json
      if (typeof window !== 'undefined' && window.pywebview && window.pywebview.api && window.pywebview.api.save_tournament_data) {
        window.pywebview.api.save_tournament_data(prettyJson).catch(err => console.error('Python save error:', err));
      }

      return prettyJson;
    } catch (e) {
      console.error('Errore salvataggio stato:', e);
      return null;
    }
  },

  async flushState(state) {
    try {
      const prettyJson = this._persistLocalAndSerialize(state);
      if (typeof window !== 'undefined' && window.pywebview && window.pywebview.api && window.pywebview.api.save_tournament_data) {
        const res = await window.pywebview.api.save_tournament_data(prettyJson);
        if (res && res.success === false) {
          return { success: false, error: res.error || 'Errore salvataggio su disco' };
        }
      }
      return { success: true };
    } catch (e) {
      console.error('Errore flush stato:', e);
      return { success: false, error: e.message || String(e) };
    }
  },

  isEveningValid(evening) {
    if (!evening || typeof evening !== 'object') return false;
    // Se già contrassegnata come verificata, non ripete i controlli
    if (evening.checked === true) return true;

    const roundsCount = parseInt(evening.roundsCount, 10);
    if (!roundsCount || roundsCount < 1) return false;
    if (!Array.isArray(evening.pairs)) return false;

    // Filtra coppie valide con nome non vuoto
    const validPairs = evening.pairs.filter(p => p && p.name && p.name.trim() !== '');
    if (validPairs.length === 0) return false;

    // Ciascuna coppia deve avere punteggi validi e non null per tutti i turni
    for (const pair of validPairs) {
      if (!Array.isArray(pair.scores)) return false;
      for (let r = 0; r < roundsCount; r++) {
        const sc = pair.scores[r];
        if (!sc || typeof sc !== 'object') return false;
        if (sc.mp === null || sc.mp === undefined || isNaN(Number(sc.mp))) return false;
        if (sc.vp === null || sc.vp === undefined || isNaN(Number(sc.vp))) return false;
      }
    }

    return true;
  },

  cleanInvalidEvenings(allGiornate, activeKey = null) {
    if (!allGiornate || typeof allGiornate !== 'object') return;
    Object.keys(allGiornate).forEach(key => {
      if (activeKey && key === activeKey) return;
      if (/^serata_/i.test(key)) {
        const ev = allGiornate[key];
        if (this.isEveningValid(ev)) {
          ev.checked = true;
        } else {
          delete allGiornate[key];
        }
      }
    });
  },

  startNewEvening(state) {
    const utils = typeof window !== 'undefined' ? window.BurracoUtils : require('./utils');
    const todayKey = `serata_${utils.getDateGGMMAA()}`;
    const curKey = state.currentGiornataKey || todayKey;

    if (!state.allGiornate) state.allGiornate = {};

    // 1. Verifica validità della serata corrente prima di archiviarla
    const enrichedPairs = this.enrichPairsWithStats(JSON.parse(JSON.stringify(state.pairs || [])), state.roundsCount, state.settings);
    const candidateCur = {
      roundsCount: state.roundsCount,
      pairs: enrichedPairs
    };

    if (this.isEveningValid(candidateCur)) {
      candidateCur.checked = true;
      state.allGiornate[curKey] = candidateCur;
    } else {
      // Se non valida (es. incompleta o vuota), viene rimossa dallo storico per non sprecare spazio
      delete state.allGiornate[curKey];
    }

    // 2. Pulizia di eventuali serate storiche pregresse non valide
    this.cleanInvalidEvenings(state.allGiornate, null);

    // 3. Nuova serata per oggi
    state.currentGiornataKey = todayKey;
    state.pairs = [];
    state.registrationConfirmed = false;
    state.highestRoundReached = 0;
    state.unlockedRounds = {};
    state.allGiornate[todayKey] = {
      roundsCount: state.roundsCount,
      pairs: [],
      registrationConfirmed: false,
      highestRoundReached: 0
    };

    this.saveState(state);
    return state;
  },

  mergeBackupData(currentState, importedData) {
    if (!importedData || typeof importedData !== 'object') {
      return { success: false, addedCount: 0, totalCount: 0, error: 'Dati non validi' };
    }

    if (!currentState.allGiornate) currentState.allGiornate = {};

    // Estrae tutte le serate presenti nel file importato
    const importedEvenings = {};
    Object.keys(importedData).forEach(k => {
      if (/^serata_/i.test(k) && typeof importedData[k] === 'object' && importedData[k] !== null) {
        importedEvenings[k] = importedData[k];
      }
    });

    if (importedData.allGiornate && typeof importedData.allGiornate === 'object') {
      Object.keys(importedData.allGiornate).forEach(k => {
        if (/^serata_/i.test(k) && typeof importedData.allGiornate[k] === 'object' && importedData.allGiornate[k] !== null) {
          importedEvenings[k] = importedData.allGiornate[k];
        }
      });
    }

    // Compatibilità legacy se presente solo pairs alla radice
    if (Object.keys(importedEvenings).length === 0 && Array.isArray(importedData.pairs)) {
      const utils = typeof window !== 'undefined' ? window.BurracoUtils : require('./utils');
      const legKey = `serata_${utils.getDateGGMMAA()}`;
      importedEvenings[legKey] = {
        roundsCount: importedData.roundsCount || 4,
        pairs: importedData.pairs
      };
    }

    let addedCount = 0;
    Object.keys(importedEvenings).forEach(k => {
      const ev = importedEvenings[k];
      // Aggiunge solo serate non ancora presenti che siano valide
      if (!currentState.allGiornate[k]) {
        if (this.isEveningValid(ev)) {
          ev.checked = true;
          currentState.allGiornate[k] = JSON.parse(JSON.stringify(ev));
          addedCount++;
        }
      }
    });

    const totalCount = Object.keys(currentState.allGiornate).filter(k => /^serata_/i.test(k)).length;
    this.saveState(currentState);

    return {
      success: true,
      addedCount,
      totalCount
    };
  },

  getSavedEvenings(state) {
    if (!state || !state.allGiornate) return [];
    const utils = typeof window !== 'undefined' ? window.BurracoUtils : require('./utils');
    const keys = Object.keys(state.allGiornate)
      .filter(k => /^serata_/i.test(k))
      .sort((a, b) => utils.parseSortKey(b).localeCompare(utils.parseSortKey(a))); // Più recenti prima

    return keys.map(k => {
      const g = state.allGiornate[k] || {};
      const pairs = Array.isArray(g.pairs) ? g.pairs : [];
      const validPairsCount = pairs.filter(p => p && p.name && p.name.trim() !== '').length;
      return {
        key: k,
        dateLabel: utils.formatGiornataLabel(k),
        pairsCount: validPairsCount,
        roundsCount: g.roundsCount || state.roundsCount || 4,
        isActive: k === state.currentGiornataKey
      };
    });
  },

  loadEvening(state, targetKey) {
    if (!state || !state.allGiornate || !state.allGiornate[targetKey]) {
      return null;
    }
    const utils = typeof window !== 'undefined' ? window.BurracoUtils : require('./utils');
    const curKey = state.currentGiornataKey || `serata_${utils.getDateGGMMAA()}`;

    // Salva lo stato della serata corrente prima di passare a un'altra
    const enrichedCurrent = this.enrichPairsWithStats(
      JSON.parse(JSON.stringify(state.pairs || [])),
      state.roundsCount,
      state.settings
    );
    state.allGiornate[curKey] = {
      roundsCount: state.roundsCount,
      pairs: enrichedCurrent
    };

    // Passa alla serata selezionata
    const target = state.allGiornate[targetKey];
    state.currentGiornataKey = targetKey;
    state.roundsCount = target.roundsCount || state.roundsCount || 4;
    state.pairs = JSON.parse(JSON.stringify(target.pairs || []));
    state.registrationConfirmed = (target.registrationConfirmed !== undefined)
      ? Boolean(target.registrationConfirmed)
      : Boolean(target.pairs && target.pairs.some(p => p.scores && p.scores.some(s => s && (s.vp !== null || s.mp !== null))));
    state.unlockedRounds = target.unlockedRounds || {};

    this.saveState(state);
    return state;
  }
};

if (typeof window !== 'undefined') {
  window.BurracoStorage = BurracoStorage;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = BurracoStorage;
}
