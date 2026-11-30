import type { ScheduledSkillKey } from "./skillSchedule";

export type StrategyScope = "global" | "character";
export type StrategyConfidence = "observed" | "validated";

export interface StrategyContext {
  mode?: "coefficient" | "selfEffects" | "maximum";
  remainingSeconds?: number;
  ultimateUses?: number | null;
  /** 完整戰鬥設定指紋；避免不同敵人、環境或裝備條件互相沿用路線。 */
  conditionKey?: string;
}

export interface StoredCombatStrategy {
  id: string;
  scope: StrategyScope;
  characterId?: string;
  label: string;
  actionSequence: ScheduledSkillKey[];
  confidence: StrategyConfidence;
  sampleCount: number;
  bestDamage: number | null;
  updatedAt: number;
  /** 使用者人工確認此路線值得保留的時間；不代表數學上已證明全域最佳。 */
  validatedAt?: number;
  validationNote?: string;
  context?: StrategyContext;
}

export interface StrategyLibraryData {
  version: 1;
  globalPrinciples: string[];
  strategies: StoredCombatStrategy[];
}

export const STRATEGY_LIBRARY_STORAGE_KEY = "dream-paradise-strength-strategies-v1";
export const DEFAULT_GLOBAL_PRINCIPLES = [
  "優先探索能延續高價值增益的技能路線。",
  "優先探索能讓多個增益重疊生效的技能路線。",
  "優先探索能讓技能冷卻與增益覆蓋時間對齊的技能路線。",
];

export function createEmptyStrategyLibrary(): StrategyLibraryData {
  return { version: 1, globalPrinciples: [...DEFAULT_GLOBAL_PRINCIPLES], strategies: [] };
}

const VALID_SKILLS = new Set<ScheduledSkillKey>([
  "normalAttack", "skill1", "skill2", "ultimate",
]);

function normalizeStrategy(value: unknown): StoredCombatStrategy | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (
    typeof item.id !== "string" || !item.id.trim() ||
    (item.scope !== "global" && item.scope !== "character") ||
    typeof item.label !== "string" || !item.label.trim() ||
    !Array.isArray(item.actionSequence) || item.actionSequence.length === 0 ||
    !item.actionSequence.every((skill) => typeof skill === "string" && VALID_SKILLS.has(skill as ScheduledSkillKey)) ||
    (item.confidence !== "observed" && item.confidence !== "validated") ||
    typeof item.sampleCount !== "number" || !Number.isSafeInteger(item.sampleCount) || item.sampleCount < 1 ||
    typeof item.updatedAt !== "number" || !Number.isFinite(item.updatedAt) ||
    !(item.bestDamage === null || (typeof item.bestDamage === "number" && Number.isFinite(item.bestDamage)))
  ) return null;

  if (item.scope === "character" && (typeof item.characterId !== "string" || !item.characterId.trim())) return null;

  let context: StrategyContext | undefined;
  if (item.context !== undefined) {
    if (!item.context || typeof item.context !== "object" || Array.isArray(item.context)) return null;
    const rawContext = item.context as Record<string, unknown>;
    if (
      (rawContext.mode !== undefined && rawContext.mode !== "coefficient" && rawContext.mode !== "selfEffects" && rawContext.mode !== "maximum") ||
      (rawContext.remainingSeconds !== undefined && (typeof rawContext.remainingSeconds !== "number" || !Number.isFinite(rawContext.remainingSeconds) || rawContext.remainingSeconds < 0)) ||
      (rawContext.ultimateUses !== undefined && rawContext.ultimateUses !== null && (typeof rawContext.ultimateUses !== "number" || !Number.isFinite(rawContext.ultimateUses) || rawContext.ultimateUses < 0)) ||
      (rawContext.conditionKey !== undefined && (typeof rawContext.conditionKey !== "string" || rawContext.conditionKey.length > 20000))
    ) return null;
    context = {
      ...(rawContext.mode !== undefined ? { mode: rawContext.mode as StrategyContext["mode"] } : {}),
      ...(rawContext.remainingSeconds !== undefined ? { remainingSeconds: rawContext.remainingSeconds as number } : {}),
      ...(rawContext.ultimateUses !== undefined ? { ultimateUses: rawContext.ultimateUses as number | null } : {}),
      ...(typeof rawContext.conditionKey === "string" ? { conditionKey: rawContext.conditionKey } : {}),
    };
  }

  // 角色策略必須有完整條件，避免舊資料或手動修改的備份被套用到不相符的戰鬥。
  if (item.scope === "character" && (!context || context.mode === undefined || context.remainingSeconds === undefined || context.ultimateUses === undefined)) return null;

  return {
    id: item.id,
    scope: item.scope,
    ...(typeof item.characterId === "string" ? { characterId: item.characterId } : {}),
    label: item.label,
    actionSequence: [...item.actionSequence] as ScheduledSkillKey[],
    confidence: item.confidence,
    sampleCount: item.sampleCount,
    bestDamage: item.bestDamage as number | null,
    updatedAt: item.updatedAt,
    ...(typeof item.validatedAt === "number" && Number.isFinite(item.validatedAt) ? { validatedAt: item.validatedAt } : {}),
    ...(typeof item.validationNote === "string" ? { validationNote: item.validationNote } : {}),
    ...(context ? { context } : {}),
  };
}

export function loadStrategyLibrary(): StrategyLibraryData {
  if (typeof localStorage === "undefined") return createEmptyStrategyLibrary();
  try {
    const raw = localStorage.getItem(STRATEGY_LIBRARY_STORAGE_KEY);
    if (!raw) return createEmptyStrategyLibrary();
    const parsed = JSON.parse(raw) as Partial<StrategyLibraryData>;
    return {
      version: 1,
      globalPrinciples: Array.isArray(parsed.globalPrinciples)
        ? parsed.globalPrinciples.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, 100)
        : [...DEFAULT_GLOBAL_PRINCIPLES],
      strategies: Array.isArray(parsed.strategies)
        ? parsed.strategies.map(normalizeStrategy).filter((item): item is StoredCombatStrategy => item !== null)
        : [],
    };
  } catch { return createEmptyStrategyLibrary(); }
}

export function saveStrategyLibrary(data: StrategyLibraryData): void {
  if (typeof localStorage !== "undefined") localStorage.setItem(STRATEGY_LIBRARY_STORAGE_KEY, JSON.stringify(data));
}

function isStrategyContextApplicable(
  strategy: StoredCombatStrategy,
  context: StrategyContext,
): boolean {
  const c = strategy.context;
  if (!c) return strategy.scope === "global";

  if (c.mode !== undefined && c.mode !== context.mode) return false;
  if (c.remainingSeconds !== undefined && c.remainingSeconds !== context.remainingSeconds) return false;
  if (c.ultimateUses !== undefined && c.ultimateUses !== context.ultimateUses) return false;
  if (c.conditionKey !== undefined && c.conditionKey !== context.conditionKey) return false;

  if (strategy.scope === "character" && (
    c.mode === undefined ||
    c.remainingSeconds === undefined ||
    c.ultimateUses === undefined ||
    c.conditionKey === undefined
  )) return false;

  return true;
}

/**
 * 由不同角色在完全相同計算條件下的觀察路線，整理出保守的全域共通順序。
 * 每個角色只投一條代表路線；至少兩個不同角色同意，該深度才會形成提示。
 * 這只影響候選探索順序，不代表技能效果可跨角色互換，也不會刪除搜尋分支。
 */
function buildGlobalConsensusSequence(
  strategies: StoredCombatStrategy[],
  context: StrategyContext,
): ScheduledSkillKey[] {
  const eligible = strategies
    .filter((strategy) => strategy.scope === "character")
    .filter((strategy) => isStrategyContextApplicable(strategy, context))
    .sort((a, b) =>
      (b.confidence === "validated" ? 1 : 0) - (a.confidence === "validated" ? 1 : 0) ||
      b.sampleCount - a.sampleCount ||
      (b.bestDamage ?? 0) - (a.bestDamage ?? 0) ||
      b.updatedAt - a.updatedAt,
    );

  // 同一角色可能累積多條路線；只採用排序最高的一條，避免重複投票。
  const representativeByCharacter = new Map<string, StoredCombatStrategy>();
  for (const strategy of eligible) {
    if (strategy.characterId && !representativeByCharacter.has(strategy.characterId)) {
      representativeByCharacter.set(strategy.characterId, strategy);
    }
  }
  if (representativeByCharacter.size < 2) return [];

  const votesByDepth = new Map<number, Map<ScheduledSkillKey, number>>();
  for (const strategy of representativeByCharacter.values()) {
    strategy.actionSequence.forEach((skill, depth) => {
      const votes = votesByDepth.get(depth) ?? new Map<ScheduledSkillKey, number>();
      votes.set(skill, (votes.get(skill) ?? 0) + 1);
      votesByDepth.set(depth, votes);
    });
  }

  const consensus: ScheduledSkillKey[] = [];
  for (let depth = 0; depth < votesByDepth.size; depth += 1) {
    const votes = votesByDepth.get(depth);
    if (!votes) break;
    const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1]);
    const [leadingSkill, leadingVotes] = ranked[0] ?? [];
    const secondVotes = ranked[1]?.[1] ?? 0;
    // 至少兩名不同角色支持，且必須有明確多數；平手時不猜測。
    if (!leadingSkill || leadingVotes < 2 || leadingVotes <= secondVotes) break;
    consensus.push(leadingSkill);
  }
  return consensus;
}

export function getPreferredSequences(
  data: StrategyLibraryData,
  characterId: string,
  context: StrategyContext = {},
): ScheduledSkillKey[][] {
  const applicable = data.strategies
    .filter((strategy) => strategy.scope === "global" || strategy.characterId === characterId)
    .filter((strategy) => isStrategyContextApplicable(strategy, context))
    .sort((a, b) =>
      (b.confidence === "validated" ? 1 : 0) - (a.confidence === "validated" ? 1 : 0) ||
      b.sampleCount - a.sampleCount ||
      (b.bestDamage ?? 0) - (a.bestDamage ?? 0),
    );

  // 保留角色專屬／明確匯入的全域路線優先權，跨角色共識只作最後一順位提示。
  const preferred = applicable.slice(0, 4).map((strategy) => [...strategy.actionSequence]);
  const consensus = buildGlobalConsensusSequence(data.strategies, context);
  if (consensus.length > 0 && preferred.length < 5) preferred.push(consensus);
  return preferred.slice(0, 5);
}


/**
 * 將一次實際模擬得到的代表路線記錄為「已觀察」策略。
 * 此資料只供後續搜尋排序，不代表路線已被證明為最佳解。
 */
export function learnCharacterStrategy(input: {
  characterId: string;
  characterName: string;
  actionSequence: ScheduledSkillKey[];
  damage: number | null;
  context: StrategyContext;
}): void {
  if (typeof localStorage === "undefined") return;
  if (!input.characterId || input.actionSequence.length === 0) return;

  const data = loadStrategyLibrary();
  const sequenceKey = input.actionSequence.join(",");
  const contextKey = JSON.stringify({
    mode: input.context.mode,
    remainingSeconds: input.context.remainingSeconds,
    ultimateUses: input.context.ultimateUses,
    conditionKey: input.context.conditionKey,
  });

  const existing = data.strategies.find((strategy) =>
    strategy.scope === "character" &&
    strategy.characterId === input.characterId &&
    strategy.actionSequence.join(",") === sequenceKey &&
    JSON.stringify({
      mode: strategy.context?.mode,
      remainingSeconds: strategy.context?.remainingSeconds,
      ultimateUses: strategy.context?.ultimateUses,
      conditionKey: strategy.context?.conditionKey,
    }) === contextKey,
  );

  const now = Date.now();
  if (existing) {
    existing.sampleCount += 1;
    if (input.damage !== null && Number.isFinite(input.damage)) {
      existing.bestDamage = existing.bestDamage === null
        ? input.damage
        : Math.max(existing.bestDamage, input.damage);
    }
    existing.updatedAt = now;
    // 重複觀察不會自動提升為 validated。
  } else {
    data.strategies.push({
      id: `character-${encodeURIComponent(input.characterId)}-${now}-${Math.random().toString(36).slice(2, 8)}`,
      scope: "character",
      characterId: input.characterId,
      label: `${input.characterName}：模擬觀察路線`,
      actionSequence: [...input.actionSequence],
      confidence: "observed",
      sampleCount: 1,
      bestDamage: input.damage !== null && Number.isFinite(input.damage) ? input.damage : null,
      updatedAt: now,
      context: { ...input.context },
    });
  }

  saveStrategyLibrary(data);
}


/** 使用者人工標記策略已驗證，保留驗證時間與備註。 */
export function validateStoredStrategy(id: string, note = ""): boolean {
  const data = loadStrategyLibrary();
  const strategy = data.strategies.find((item) => item.id === id);
  if (!strategy) return false;
  strategy.confidence = "validated";
  strategy.validatedAt = Date.now();
  strategy.validationNote = note.trim();
  strategy.updatedAt = Date.now();
  saveStrategyLibrary(data);
  return true;
}

/** 將已驗證策略退回觀察狀態。 */
export function resetStoredStrategyValidation(id: string): boolean {
  const data = loadStrategyLibrary();
  const strategy = data.strategies.find((item) => item.id === id);
  if (!strategy) return false;
  strategy.confidence = "observed";
  delete strategy.validatedAt;
  delete strategy.validationNote;
  strategy.updatedAt = Date.now();
  saveStrategyLibrary(data);
  return true;
}

/** 刪除指定策略。 */
export function deleteStoredStrategy(id: string): boolean {
  const data = loadStrategyLibrary();
  const next = data.strategies.filter((item) => item.id !== id);
  if (next.length === data.strategies.length) return false;
  data.strategies = next;
  saveStrategyLibrary(data);
  return true;
}


/** 匯出可攜式策略備份；不包含瀏覽器以外的個人資料。 */
export function exportStrategyLibraryJson(): string {
  const data = loadStrategyLibrary();
  return JSON.stringify({
    format: "dream-paradise-strength-strategy-library",
    version: 1,
    exportedAt: new Date().toISOString(),
    data,
  }, null, 2);
}

export type StrategyImportMode = "merge" | "replace";
export interface StrategyImportResult {
  added: number;
  updated: number;
  total: number;
}

/**
 * 匯入策略備份。預設由呼叫端選擇合併或取代；只接受本工具匯出的 v1 格式。
 * 合併時以策略 ID 為鍵，備份中的同 ID 資料會更新現有資料。
 */
export function importStrategyLibraryJson(
  raw: string,
  mode: StrategyImportMode,
): StrategyImportResult {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object") {
    throw new Error("備份檔格式不正確。");
  }

  const root = parsed as Record<string, unknown>;
  const candidate = root.data && typeof root.data === "object"
    ? root.data as Record<string, unknown>
    : root;

  if (
    (root.format !== undefined && root.format !== "dream-paradise-strength-strategy-library") ||
    candidate.version !== 1 ||
    !Array.isArray(candidate.strategies)
  ) {
    throw new Error("不支援這個備份格式或版本。");
  }

  const importedStrategies: StoredCombatStrategy[] = candidate.strategies
    .map(normalizeStrategy)
    .filter((item): item is StoredCombatStrategy => item !== null);

  if (candidate.strategies.length > 0 && importedStrategies.length === 0) {
    throw new Error("備份內沒有可匯入的有效策略，原有資料未變更。");
  }

  const principles = Array.isArray(candidate.globalPrinciples)
    ? candidate.globalPrinciples.filter((value): value is string => typeof value === "string")
    : [...DEFAULT_GLOBAL_PRINCIPLES];
  const current = loadStrategyLibrary();
  let added = 0;
  let updated = 0;
  let strategies: StoredCombatStrategy[];

  if (mode === "replace") {
    strategies = importedStrategies;
    added = importedStrategies.length;
  } else {
    const byId = new Map(current.strategies.map((strategy) => [strategy.id, strategy]));
    for (const strategy of importedStrategies) {
      if (byId.has(strategy.id)) updated += 1;
      else added += 1;
      byId.set(strategy.id, strategy);
    }
    strategies = [...byId.values()];
  }

  saveStrategyLibrary({
    version: 1,
    globalPrinciples: mode === "replace" ? principles : current.globalPrinciples,
    strategies,
  });
  return { added, updated, total: strategies.length };
}
