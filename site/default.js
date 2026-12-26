import Alpine from '@alpinejs/csp';
import { charts, findIndex, read } from './lib/charts.js';
import { blendMap, drawChart, drawMap } from './lib/draw.js';
import { createReport, nameFile, toCsv } from './lib/report.js';
import { causes, defaults, describeTime, describeUnit, fromHash, groups, isActive, leanings, presets, reaches, sanitize, settings, toHash, VERSION } from './lib/settings.js';
import { Simulation } from './lib/simulation.js';

const STEPS_WORTH_COMPARING = 50;
const MILLISECONDS_PER_FRAME = 12;
// Together with blending, this keeps every spot of the map below three flashes per second (WCAG 2.3.1), at any speed
const MILLISECONDS_PER_MAP = 200;
const MILLISECONDS_BLENDING = 60;
// How long the simulation needs to be too slow, or fast enough again, before the notice changes
const MILLISECONDS_BEHIND = 2000;
// When this many steps in a row each take longer than this, the simulation pauses, as the page would hardly respond
const MILLISECONDS_PER_STEP = 150;
const STEPS_TOO_SLOW = 3;
const SECONDS_LINES = 0.8;
const MAX_LINES = 120;

const DIRECTIONS = { ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1] };

const REASONS = {
  access: 'Access to resources',
  connection: 'Working with and helping others',
  used: 'Being used',
  comparison: 'Having less than others',
  empathy: 'Well-being of others',
  power: 'Using others',
  resentment: 'Resentment',
  wealth: 'Wealth beyond a reserve'
};

const SCALES = {
  wellbeing: ['Struggling', 'Thriving'],
  reach: ['No one else', 'Everyone'],
  stock: ['Nothing', 'Plenty'],
  strain: ['Rested', 'Exhausted'],
  resentment: ['None', 'Full']
};

const formatNumber = (value, digits = 0) => value.toLocaleString('en', { maximumFractionDigits: digits, minimumFractionDigits: digits });
const formatReading = (value, { smooth }) => formatNumber(value, smooth && value < 10 ? 1 : 0);
const formatOptional = (value) => value === null ? '–' : formatNumber(value);

// Kept out of Alpine’s state, as its proxies would slow down the simulation and break comparisons between people
let world;
let previous = null;
let selected = null;
let timerHash;
let batches = [];
let slowSteps = 0;
let isSlowAccepted = false;
const scene = document.createElement('canvas');
let isMapOutdated = true;
// For reports: the settings a run began with, and what changed since
let initial;
let changes = [];

// Valid HTML rules out `:attr` and `@event`, so those live in `x-bind` objects, under full names, because Alpine maps its shorthands to the default prefix before `prefix()` runs
const simulation = () => ({
  altered: false,
  announcement: '',
  behind: false,
  charts,
  copied: false,
  expanded: false,
  extinct: false,
  groups: groups.map((group) => ({ ...group, settings: settings.filter((setting) => setting.group === group.key) })),
  hovered: null,
  leanings,
  notice: '',
  overloaded: false,
  person: null,
  presets,
  readings: {},
  rows: [],
  running: false,
  showBorders: true,
  showInteractions: true,
  speed: 10,
  step: 0,
  values: { ...defaults },
  version: VERSION,
  versionLink: VERSION,
  view: 'wellbeing',

  init() {
    this.load();
    window.addEventListener('hashchange', () => this.load());
    window.addEventListener('resize', () => this.refresh());
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.refresh());
    for (const key of ['showBorders', 'showInteractions', 'view']) this.$watch(key, () => this.refresh());
    this.showInteractions = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // Charts don’t exist until Alpine has rendered them
    this.$nextTick(() => {
      this.refresh();
      this.animate();
    });
  },

  bindChart: {
    'data-x-bind:aria-label'() {
      return `Line chart: ${this.chart.title}`;
    },
    'data-x-bind:role'() {
      return 'img';
    },
    'data-x-on:pointerleave'() {
      this.hovered = null;
      this.refresh();
    },
    'data-x-on:pointermove'(event) {
      const last = Math.max(STEPS_WORTH_COMPARING, world.time);
      const step = Math.round(event.offsetX / event.target.clientWidth * last);
      this.hovered = Math.max(0, Math.min(world.time, step));
      this.refresh();
    }
  },

  bindChoice: {
    'data-x-bind:aria-describedby'() {
      return `${this.setting.key}-leaning ${this.setting.key}-hint`;
    },
    'data-x-bind:disabled'() {
      return !isActive(this.setting, this.values);
    },
    'data-x-bind:id'() {
      return this.setting.key;
    },
    'data-x-effect'() {
      const value = this.values[this.setting.key];
      this.$nextTick(() => {
        this.$el.value = value;
      });
    },
    'data-x-on:change'(event) {
      this.set(this.setting.key, event.target.value);
    }
  },

  bindGroup: {
    'data-x-bind:open'() {
      return this.group.key === 'essentials' || this.group.key === 'care';
    },
    'data-x-on:toggle'() {
      this.expanded = this.listGroups().every(({ open }) => open);
    }
  },

  bindHint: {
    'data-x-bind:id'() {
      return `${this.setting.key}-hint`;
    }
  },

  bindKey: {
    'data-x-bind:data-dashed'() {
      return this.series.dashed ? '' : null;
    },
    'data-x-bind:style'() {
      return { '--key': `var(--chart-${this.series.color})` };
    }
  },

  bindLabel: {
    'data-x-bind:for'() {
      return this.setting.key;
    }
  },

  bindLeaning: {
    'data-x-bind:id'() {
      return `${this.setting.key}-leaning`;
    }
  },

  bindHistory: {
    'data-x-bind:max'() {
      return this.step;
    },
    'data-x-effect'() {
      const value = this.hovered ?? this.step;
      this.$nextTick(() => {
        this.$el.value = value;
      });
    },
    'data-x-on:input'(event) {
      const step = event.target.valueAsNumber;
      this.hovered = step < world.time ? step : null;
      this.refresh();
    }
  },

  bindMap: {
    // Moves to the closest person in the direction of the arrow
    'data-x-on:keydown'(event) {
      if (event.key === 'Escape') this.deselect();
      const direction = DIRECTIONS[event.key];
      if (!direction) return;
      event.preventDefault();
      const start = selected ?? { x: world.size / 2, y: world.size / 2 };
      let best = Infinity;
      let next = null;
      for (const person of world.people) {
        const along = (person.x - start.x) * direction[0] + (person.y - start.y) * direction[1];
        const aside = Math.abs((person.x - start.x) * direction[1]) + Math.abs((person.y - start.y) * direction[0]);
        if (along <= 0 || along + aside * 2 >= best) continue;
        best = along + aside * 2;
        next = person;
      }
      if (next) this.select(next);
    },
    'data-x-on:click'(event) {
      const cell = event.target.clientWidth / world.size;
      const gap = (person) => Math.hypot((person.x + 0.5) * cell - event.offsetX, (person.y + 0.5) * cell - event.offsetY);
      const nearest = world.people.reduce((best, person) => !best || gap(person) < gap(best) ? person : best, null);
      this.select(nearest && gap(nearest) < Math.max(12, cell * 1.5) ? nearest : null);
    }
  },

  bindNumber: {
    'data-x-bind:aria-describedby'() {
      return `${this.setting.key}-leaning ${this.setting.key}-hint`;
    },
    'data-x-bind:disabled'() {
      return !isActive(this.setting, this.values);
    },
    'data-x-bind:id'() {
      return this.setting.key;
    },
    'data-x-bind:max'() {
      return this.setting.max;
    },
    'data-x-bind:min'() {
      return this.setting.min;
    },
    'data-x-bind:step'() {
      return this.setting.step;
    },
    'data-x-bind:type'() {
      return this.setting.field ? 'number' : 'range';
    },
    // Set last, as browsers would otherwise fit the value to the default range of 0 to 100
    'data-x-effect'() {
      const value = this.values[this.setting.key];
      this.$nextTick(() => {
        this.$el.value = value;
      });
    },
    'data-x-on:change'(event) {
      this.set(this.setting.key, event.target.valueAsNumber);
      event.target.value = this.values[this.setting.key];
    },
    'data-x-on:input'(event) {
      if (!this.setting.field) this.set(this.setting.key, event.target.valueAsNumber);
    }
  },

  // Selects are set after their options exist
  bindPreset: {
    'data-x-effect'() {
      const value = this.presetKey;
      this.$nextTick(() => {
        this.$el.value = value;
      });
    },
    'data-x-on:change'(event) {
      const { values } = presets.find(({ key }) => key === event.target.value);
      this.apply({ ...defaults, ...values, seed: this.values.seed });
    }
  },

  bindReset: {
    'data-x-bind:aria-label'() {
      return `Reset “${this.setting.label}”`;
    },
    'data-x-on:click'() {
      this.set(this.setting.key, this.setting.value);
    }
  },

  bindRun: {
    'data-x-bind:disabled'() {
      return this.extinct;
    },
    'data-x-on:click'() {
      this.toggle();
    }
  },

  bindScale: {
    'data-x-bind:data-view'() {
      return this.view;
    }
  },

  bindStep: {
    'data-x-bind:disabled'() {
      return this.extinct;
    },
    'data-x-on:click'() {
      this.stepOnce();
    }
  },

  bindToggle: {
    'data-x-bind:aria-describedby'() {
      return `${this.setting.key}-leaning ${this.setting.key}-hint`;
    },
    'data-x-bind:checked'() {
      return this.values[this.setting.key];
    },
    'data-x-bind:disabled'() {
      return !isActive(this.setting, this.values);
    },
    'data-x-bind:id'() {
      return this.setting.key;
    },
    'data-x-on:change'(event) {
      this.set(this.setting.key, event.target.checked);
    }
  },

  bindOption(value) {
    return { 'data-x-bind:value': () => value };
  },

  on(type, method) {
    return { [`data-x-on:${type}`]: () => this[method]() };
  },

  get pace() {
    const speed = Number(this.speed);
    return `${speed} ${speed === 1 ? 'step' : 'steps'} per second`;
  },

  get time() {
    return describeTime(this.step);
  },

  get noteCharts() {
    const parts = ['Point at a chart, or use the slider, to read past values. Births, deaths, interactions, and resistance are averages of 10 steps, or more for older steps of long runs.', 'Resources can exceed the limit of regrowth: What people hold has no limit, and what they leave behind without family and friends returns to the land in one place.'];
    if (this.hovered !== null) parts.unshift(`Showing step ${formatNumber(this.hovered)}.`);
    return parts.join(' ');
  },

  get presetKey() {
    const { seed } = this.values;
    const own = toHash(this.values);
    return presets.find(({ values }) => toHash({ ...defaults, ...values, seed }) === own)?.key ?? '';
  },

  get scale() {
    return SCALES[this.view];
  },

  format({ key, unit }) {
    const value = this.values[key];
    if (reaches.some((reach) => reach.key === key)) {
      const sum = reaches.reduce((total, reach) => total + this.values[reach.key], 0);
      return `${formatNumber(sum ? value / sum * 100 : 100 / reaches.length)}% of people`;
    }
    return `${value.toLocaleString('en')}${describeUnit(value, unit)}`;
  },

  load() {
    const { values, version } = fromHash(window.location.hash);
    this.values = values;
    this.versionLink = version;
    this.restart();
  },

  apply(values) {
    this.values = sanitize(values);
    this.versionLink = VERSION;
    this.saveHash();
    this.restart();
  },

  set(key, value) {
    const values = sanitize({ ...this.values, [key]: value });
    if (values[key] === this.values[key]) return;
    if (settings.find((setting) => setting.key === key).starts) {
      this.apply(values);
      return;
    }
    this.track(key, this.values[key], values[key]);
    this.values = values;
    world.settings[key] = values[key];
    if (world.time) this.altered = true;
    this.saveHash();
    this.refresh();
  },

  track(key, from, to) {
    if (!world.time) {
      initial[key] = to;
      return;
    }
    const last = changes.at(-1);
    // Sliders report every value on the way
    if (last?.key === key && last.step === world.time) last.to = to;
    else changes.push({ step: world.time, key, from, to });
  },

  // Delayed, as browsers limit how often the address may change
  saveHash() {
    clearTimeout(timerHash);
    timerHash = setTimeout(() => window.history.replaceState(null, '', `#${toHash(this.values)}`), 250);
  },

  restart() {
    if (world?.time >= STEPS_WORTH_COMPARING) previous = world.history;
    world = new Simulation(this.values);
    initial = { ...this.values };
    changes = [];
    selected = null;
    batches = [];
    slowSteps = 0;
    isSlowAccepted = false;
    this.altered = false;
    this.behind = false;
    this.hovered = null;
    this.overloaded = false;
    this.running = false;
    this.refresh();
  },

  reseed() {
    this.apply({ ...this.values, seed: 1 + Math.floor(Math.random() * 999999) });
  },

  resetAll() {
    this.apply(defaults);
  },

  listGroups() {
    return [...document.querySelectorAll('.settings details')];
  },

  toggleGroups() {
    const open = !this.expanded;
    for (const group of this.listGroups()) group.open = open;
  },

  toggle() {
    this.running = !this.running;
    if (this.overloaded) isSlowAccepted = true;
    this.overloaded = false;
    batches = [];
    this.refresh();
  },

  // Pauses once per run, so that people can still decide to go on
  pauseIfTooSlow(duration) {
    slowSteps = duration > MILLISECONDS_PER_STEP ? slowSteps + 1 : 0;
    if (!this.running || isSlowAccepted || slowSteps < STEPS_TOO_SLOW) return;
    this.toggle();
    this.behind = false;
    this.overloaded = true;
  },

  stepOnce() {
    this.running = false;
    this.advance();
    this.refresh();
  },

  selectRandom() {
    this.select(world.people[Math.floor(Math.random() * world.people.length)] ?? null);
  },

  // Pauses, as people would otherwise often die before one can read about them
  select(person) {
    const isPausing = Boolean(person) && this.running;
    selected = person;
    if (isPausing) this.toggle();
    else this.refresh();
    // Announced once, as the details keep changing while the simulation runs
    this.announcement = this.person ? `${isPausing ? 'Paused. ' : ''}Selected: ${this.person.summary}` : 'Selection cleared';
  },

  deselect() {
    this.select(null);
  },

  advance() {
    world.step();
    if (!world.people.length) {
      this.behind = false;
      this.running = false;
    }
    const { interactions } = world;
    // Where lines would pile up, only a sample is kept (but all mutinies are)
    const every = Math.ceil(interactions.length * this.countFading() / MAX_LINES);
    batches.push({ interactions: interactions.filter(({ type }, i) => type === 'mutinies' || i % every === 0), time: world.time });
  },

  // The number of steps over which lines fade
  countFading() {
    return Math.max(1, Math.round(this.speed * SECONDS_LINES));
  },

  // Fades lines in and out while running, to avoid flicker, and shows all lines of the current step otherwise
  collectLines() {
    if (!this.showInteractions) return [];
    if (!this.running) return [{ interactions: world.interactions, strength: 1 }];
    const count = this.countFading();
    batches = batches.filter(({ time }) => world.time - time < count);
    return batches.map(({ interactions, time }) => {
      const progress = (world.time - time + 0.5) / count;
      return { interactions, strength: Math.min(1, progress * 4, (1 - progress) * 1.5) };
    });
  },

  async copyLink() {
    const url = this.createUrl(this.values);
    try {
      await navigator.clipboard.writeText(url);
      this.copied = true;
      setTimeout(() => {
        this.copied = false;
      }, 2000);
    } catch {
      window.prompt('Copy this link:', url);
    }
  },

  createUrl(values) {
    const url = new URL(window.location.href);
    url.hash = toHash(values);
    return url.href;
  },

  save(content, type, extension) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([content], { type }));
    link.download = `${nameFile(world)}.${extension}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  },

  downloadData() {
    this.save(toCsv(world.history), 'text/csv', 'csv');
  },

  downloadReport() {
    const map = document.createElement('canvas');
    // Unlike the map on the page, shows all interactions of the current step, even while running
    const current = this.showInteractions ? [{ interactions: world.interactions, strength: 1 }] : [];
    drawMap(map, document.getElementById('map').clientWidth, world, { batches: current, selected: selected?.cause ? null : selected, showBorders: this.showBorders, view: this.view });
    const image = map.toDataURL('image/png');
    const report = createReport({ changes, date: new Date(), image, url: this.createUrl(initial), values: initial, world });
    this.save(report, 'text/html', 'html');
  },

  animate() {
    let last = performance.now();
    let due = 0;
    let drawn = -Infinity;
    let turning = 0;
    const frame = (now) => {
      // Skips time spent in background tabs
      const speed = Number(this.speed);
      due = Math.min(due + (now - last) / 1000 * speed, speed);
      const passed = now - last;
      const strength = 1 - Math.exp(-passed / MILLISECONDS_BLENDING);
      last = now;
      if (!this.running) due = 0;
      const start = performance.now();
      let stepped = false;
      while (this.running && due >= 1 && performance.now() - start < MILLISECONDS_PER_FRAME) {
        const begun = performance.now();
        this.advance();
        this.pauseIfTooSlow(performance.now() - begun);
        due--;
        stepped = true;
      }
      const isBehind = this.running && due >= 1;
      // Limited per frame, so that returning from a background tab doesn’t count
      turning = isBehind === this.behind ? 0 : turning + Math.min(passed, 100);
      if (turning >= MILLISECONDS_BEHIND) this.behind = isBehind;
      if (stepped || turning >= MILLISECONDS_BEHIND) this.refresh();
      const map = document.getElementById('map');
      if (isMapOutdated && map.clientWidth && now - drawn >= MILLISECONDS_PER_MAP) {
        this.drawScene();
        drawn = now;
      }
      if (scene.width) blendMap(map, scene, strength);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  },

  drawScene() {
    drawMap(scene, document.getElementById('map').clientWidth, world, { batches: this.collectLines(), selected: selected?.cause ? null : selected, showBorders: this.showBorders, view: this.view });
    isMapOutdated = false;
  },

  refresh() {
    this.step = world.time;
    this.extinct = !world.people.length;
    this.notice = this.describeNotice();
    const isKnownDead = Boolean(this.person?.death);
    this.person = this.describePerson();
    if (this.person?.death && !isKnownDead) this.announcement = this.person.death;
    this.rows = world.summarize().map(({ name, ...numbers }) => ({
      name,
      ...Object.fromEntries(Object.entries(numbers).map(([key, value]) => [key, formatOptional(value)]))
    }));
    const index = findIndex(world.history, this.hovered ?? world.time);
    this.readings = Object.fromEntries(charts.flatMap(({ counts = [], series }) => [...series, ...counts]).map((entry) => [entry.key, formatReading(read(world.history, index, entry), entry)]));
    isMapOutdated = true;
    document.querySelectorAll('figure canvas').forEach((canvas, i) => drawChart(canvas, charts[i], world.history, previous, this.hovered));
  },

  describeNotice() {
    const parts = [];
    if (!world.time && !this.running) parts.push('Ready to run with the current settings.');
    if (this.extinct) parts.push('Everyone died. Change something, and restart.');
    if (this.overloaded) parts.push('Paused, as single steps take very long with this world on your device. Run to continue anyway, or restart with a smaller grid or fewer people.');
    if (this.behind) parts.push('Your device can’t keep up with this speed and world, so the simulation runs as fast as it can.');
    if (this.altered) parts.push('You changed settings during this run. Restart to see what your link shows.');
    if (this.versionLink !== VERSION) parts.push(`This link was made with model ${this.versionLink}, so results may differ.`);
    return parts.join(' ');
  },

  describePerson() {
    if (!selected) return null;
    const { age, cause, exploitation, grudges, hoarding, wellbeing, reach, reasons, stock, ties } = selected;
    return {
      death: cause ? `Died of ${causes[cause].toLowerCase()} after ${describeTime(age)}.` : '',
      summary: `Well-being ${formatNumber(wellbeing)}, ${formatNumber(age)} steps old, with ${formatNumber(stock)} resources and ${formatNumber(ties.size)} family and friends. Circle of care: ${reaches[reach].name.toLowerCase()}. Readiness to exploit ${formatNumber(exploitation * 100)}%, saving and hoarding ${formatNumber(hoarding * 100)}%. People resented: ${formatNumber(grudges.size)}.`,
      reasons: [
        { label: 'Baseline', value: formatNumber(world.settings.baseline) },
        ...Object.entries(REASONS).map(([key, label]) => ({ label, value: reasons[key].toLocaleString('en', { maximumFractionDigits: 0, signDisplay: 'exceptZero' }).replace('-', '−') }))
      ]
    };
  }
});

Alpine.prefix('data-x-');
Alpine.data('simulation', simulation);
Alpine.start();