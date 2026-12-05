// 118 号元素周期表（按原子序数 1..118 顺序，用于把 Gemini 4 元素代号映射为图例缩写如 10Ne / 1H / 6C）。
const ELEMENTS_RAW = [
  'H:Hydrogen', 'He:Helium', 'Li:Lithium', 'Be:Beryllium', 'B:Boron', 'C:Carbon', 'N:Nitrogen', 'O:Oxygen', 'F:Fluorine', 'Ne:Neon',
  'Na:Sodium', 'Mg:Magnesium', 'Al:Aluminium', 'Si:Silicon', 'P:Phosphorus', 'S:Sulfur', 'Cl:Chlorine', 'Ar:Argon',
  'K:Potassium', 'Ca:Calcium', 'Sc:Scandium', 'Ti:Titanium', 'V:Vanadium', 'Cr:Chromium', 'Mn:Manganese', 'Fe:Iron', 'Co:Cobalt', 'Ni:Nickel',
  'Cu:Copper', 'Zn:Zinc', 'Ga:Gallium', 'Ge:Germanium', 'As:Arsenic', 'Se:Selenium', 'Br:Bromine', 'Kr:Krypton',
  'Rb:Rubidium', 'Sr:Strontium', 'Y:Yttrium', 'Zr:Zirconium', 'Nb:Niobium', 'Mo:Molybdenum', 'Tc:Technetium', 'Ru:Ruthenium', 'Rh:Rhodium', 'Pd:Palladium',
  'Ag:Silver', 'Cd:Cadmium', 'In:Indium', 'Sn:Tin', 'Sb:Antimony', 'Te:Tellurium', 'I:Iodine', 'Xe:Xenon',
  'Cs:Caesium', 'Ba:Barium', 'La:Lanthanum', 'Ce:Cerium', 'Pr:Praseodymium', 'Nd:Neodymium', 'Pm:Promethium', 'Sm:Samarium', 'Eu:Europium', 'Gd:Gadolinium',
  'Tb:Terbium', 'Dy:Dysprosium', 'Ho:Holmium', 'Er:Erbium', 'Tm:Thulium', 'Yb:Ytterbium', 'Lu:Lutetium', 'Hf:Hafnium', 'Ta:Tantalum', 'W:Tungsten',
  'Re:Rhenium', 'Os:Osmium', 'Ir:Iridium', 'Pt:Platinum', 'Au:Gold', 'Hg:Mercury', 'Tl:Thallium', 'Pb:Lead', 'Bi:Bismuth', 'Po:Polonium',
  'At:Astatine', 'Rn:Radon', 'Fr:Francium', 'Ra:Radium', 'Ac:Actinium', 'Th:Thorium', 'Pa:Protactinium', 'U:Uranium', 'Np:Neptunium', 'Pu:Plutonium',
  'Am:Americium', 'Cm:Curium', 'Bk:Berkelium', 'Cf:Californium', 'Es:Einsteinium', 'Fm:Fermium', 'Md:Mendelevium', 'No:Nobelium', 'Lr:Lawrencium', 'Rf:Rutherfordium',
  'Db:Dubnium', 'Sg:Seaborgium', 'Bh:Bohrium', 'Hs:Hassium', 'Mt:Meitnerium', 'Ds:Darmstadtium', 'Rg:Roentgenium', 'Cn:Copernicium', 'Nh:Nihonium', 'Fl:Flerovium',
  'Mc:Moscovium', 'Lv:Livermorium', 'Ts:Tennessine', 'Og:Oganesson',
];

const ELEMENT_BY_NAME = new Map();
ELEMENTS_RAW.forEach((entry, index) => {
  const [sym, name] = entry.split(':');
  const item = Object.freeze({ z: index + 1, sym, name });
  ELEMENT_BY_NAME.set(name.toLowerCase(), item);
});
// 兼容美式拼写变体。
ELEMENT_BY_NAME.set('aluminum', ELEMENT_BY_NAME.get('aluminium'));
ELEMENT_BY_NAME.set('cesium', ELEMENT_BY_NAME.get('caesium'));

const EFFORT_RULES = [
  { pattern: /(?:^|[-_])(xhigh|extra[-_]?high|max)$/i, value: Object.freeze({ raw: 'xhigh', label: 'XHigh', short: 'XH', tone: 'xhigh' }) },
  { pattern: /(?:^|[-_])(high)$/i, value: Object.freeze({ raw: 'high', label: 'High', short: 'H', tone: 'high' }) },
  { pattern: /(?:^|[-_])(medium|med)$/i, value: Object.freeze({ raw: 'medium', label: 'Med', short: 'M', tone: 'medium' }) },
  { pattern: /(?:^|[-_])(low|minimal)$/i, value: Object.freeze({ raw: 'low', label: 'Low', short: 'L', tone: 'low' }) },
];

const TRAILING_NOISE = /(?:^|[-_])(?:preview|thinking|latest|20\d{6})$/i;
const CLAUDE_CODE = Object.freeze({ opus: 'OP', sonnet: 'SN', haiku: 'HK' });

const titleCase = (word) => (word ? word[0].toUpperCase() + word.slice(1).toLowerCase() : '');

function normalizeVersion(raw) {
  if (!raw) return '';
  return raw.replace(/-/g, '.').replace(/^\.+|\.+$/g, '');
}

function fallbackSymbol(rawId) {
  const tokens = rawId.split(/[^a-zA-Z0-9]+/).filter(Boolean);
  if (tokens.length >= 2) {
    const initials = tokens.slice(0, 3).map((token) => token[0].toUpperCase()).join('');
    if (initials.length >= 2) return initials;
  }
  return rawId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 4).toUpperCase() || 'AI';
}

function stripTrailingModifiers(raw) {
  let rest = raw;
  let effort = null;
  let tiered = false;
  for (;;) {
    let changed = false;
    if (!effort) {
      for (const rule of EFFORT_RULES) {
        const match = rule.pattern.exec(rest);
        if (match) {
          effort = rule.value;
          rest = rest.slice(0, match.index);
          changed = true;
          break;
        }
      }
      if (changed) continue;
    }
    if (!tiered && /(?:^|[-_])tiered$/i.test(rest)) {
      tiered = true;
      rest = rest.replace(/(?:^|[-_])tiered$/i, '');
      changed = true;
      continue;
    }
    if (TRAILING_NOISE.test(rest)) {
      rest = rest.replace(TRAILING_NOISE, '');
      changed = true;
      continue;
    }
    if (!changed) break;
  }
  return { rest, effort, tiered };
}

export function parseModelId(rawId) {
  const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
  if (!trimmed) return null;

  const { rest, effort, tiered } = stripTrailingModifiers(trimmed);

  // 1. Orchestrator (#0 ORCH)
  if (/^(?:.*[-_])?(?:orch|orchestrator)$/i.test(rest)) {
    return {
      rawId: trimmed,
      family: 'Orchestrator',
      keycap: { num: '#0', sym: 'ORCH' },
      displayName: 'Orchestrator',
      shortName: 'Orchestrator',
      tiered,
      effort,
    };
  }

  // 2. Gemini 元素周期表系列，例如 gemini-4-neon-high / gemini-4-hydrogen-tiered-high
  const elementMatch = /^gemini-(\d+(?:\.\d+)?)-([a-z]+)$/i.exec(rest);
  if (elementMatch) {
    const [, version, elementRaw] = elementMatch;
    const element = ELEMENT_BY_NAME.get(elementRaw.toLowerCase());
    if (element) {
      return {
        rawId: trimmed,
        family: 'Gemini ' + version,
        keycap: { num: String(element.z), sym: element.sym },
        displayName: 'Gemini ' + version + ' ' + element.name + (tiered ? ' Tiered' : ''),
        shortName: element.name + (tiered ? '*' : ''),
        tiered,
        effort,
      };
    }
  }

  // 3. Claude 系列（OP · Opus / SN · Sonnet / HK · Haiku）
  const claudeNew = /^claude-(opus|sonnet|haiku)(?:-(.+))?$/i.exec(rest);
  const claudeLegacy = !claudeNew ? /^claude-(\d+(?:[-.]\d+)?)-(opus|sonnet|haiku)(?:-(.+))?$/i.exec(rest) : null;
  if (claudeNew || claudeLegacy) {
    const tier = (claudeNew ? claudeNew[1] : claudeLegacy[2]).toLowerCase();
    const versionPart = claudeNew ? claudeNew[2] : claudeLegacy[1];
    const version = versionPart && /^\d+(?:[-.]\d+)*$/.test(versionPart) ? normalizeVersion(versionPart) : '';
    const sym = CLAUDE_CODE[tier];
    const name = titleCase(tier) + (version ? ' ' + version : '');
    return {
      rawId: trimmed,
      family: 'Claude',
      keycap: { num: '', sym },
      displayName: 'Claude ' + name,
      shortName: name,
      tiered,
      effort,
    };
  }

  // 4. 传统 Gemini 版本系列，例如 gemini-2.5-flash / gemini-3-pro
  const geminiLegacy = /^gemini-(\d+(?:[-.]\d+)?)-(flash-lite|flash|pro|ultra)(?:-(.+))?$/i.exec(rest);
  if (geminiLegacy) {
    const version = normalizeVersion(geminiLegacy[1]);
    const variant = geminiLegacy[2].split('-').map(titleCase).join(' ');
    return {
      rawId: trimmed,
      family: 'Gemini ' + version,
      keycap: { num: '', sym: 'G' + version },
      displayName: 'Gemini ' + version + ' ' + variant + (tiered ? ' Tiered' : ''),
      shortName: variant + (tiered ? '*' : ''),
      tiered,
      effort,
    };
  }

  // 5. GPT 系列兜底
  const gptMatch = /^gpt-(\d+(?:[-.]\d+)?)(?:-(.+))?$/i.exec(rest);
  if (gptMatch) {
    const version = normalizeVersion(gptMatch[1]);
    const suffix = gptMatch[2] ? ' ' + gptMatch[2].split('-').map(titleCase).join(' ') : '';
    const name = 'GPT ' + version + suffix;
    return {
      rawId: trimmed,
      family: 'GPT',
      keycap: { num: '', sym: 'GPT' },
      displayName: name,
      shortName: version + suffix,
      tiered,
      effort,
    };
  }

  // 6. 未知模型兜底：展示原值并生成安全缩写
  const sym = fallbackSymbol(rest || trimmed);
  return {
    rawId: trimmed,
    family: null,
    keycap: { num: '', sym },
    displayName: trimmed,
    shortName: rest || trimmed,
    tiered,
    effort,
  };
}

export function formatModelInfo({ cascadeId, status = 'pending', model = null, history = [], stepIndex = null, updatedAt = null } = {}) {
  const parsed = status === 'ready' ? parseModelId(model) : null;
  if (!parsed) {
    return {
      cascadeId: cascadeId ?? '',
      status: 'pending',
      rawId: null,
      keycap: { num: '', sym: '…' },
      label: 'Model…',
      effort: null,
      tiered: false,
      fullTitle: '等待子代理首步模型响应',
      history: [],
      switched: false,
      stepIndex: null,
      updatedAt,
    };
  }

  const normalizedHistory = Array.isArray(history) && history.length ? history : [parsed.rawId];
  const keycapText = parsed.keycap.num
    ? (parsed.keycap.num.startsWith('#') ? parsed.keycap.num + ' ' + parsed.keycap.sym : parsed.keycap.num + parsed.keycap.sym)
    : parsed.keycap.sym;
  const effortTitle = parsed.effort ? ' (' + parsed.effort.label + ')' : '';
  const showPrefix = Boolean(parsed.keycap.num) || parsed.family === 'Claude';
  const fullTitle = (showPrefix ? keycapText + ' · ' : '') + parsed.displayName + effortTitle;

  return {
    cascadeId: cascadeId ?? '',
    status: 'ready',
    rawId: parsed.rawId,
    keycap: parsed.keycap,
    label: parsed.shortName,
    effort: parsed.effort,
    tiered: parsed.tiered,
    fullTitle,
    history: normalizedHistory,
    switched: normalizedHistory.length > 1,
    stepIndex: Number.isSafeInteger(stepIndex) && stepIndex >= 0 ? stepIndex : null,
    updatedAt,
  };
}

// 此函数会被序列化到浏览器端，不得引用外部作用域。
export function pickBadgeMode(footerWidth) {
  if (!Number.isFinite(footerWidth) || footerWidth <= 0) return 'regular';
  if (footerWidth >= 420) return 'regular';
  if (footerWidth >= 320) return 'compact';
  if (footerWidth >= 250) return 'narrow';
  return 'tiny';
}
