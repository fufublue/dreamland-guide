import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadStrengthData } from "./data/loadStrengthData";
import { loadTaiwanReleasedCharacterNames } from "./data/taiwanCharacterFilter";
import { DEFAULT_CHARACTER_FILTERS, DEFAULT_ENVIRONMENT } from "./settings";
import { calculateCharacterStats } from "./calculations/characterStats";
import { calculateCharacterDamage } from "./calculations/characterDamage";
import {
  deleteStoredStrategy,
  exportStrategyLibraryJson,
  importStrategyLibraryJson,
  getPreferredSequences,
  learnCharacterStrategy,
  loadStrategyLibrary,
  resetStoredStrategyValidation,
  validateStoredStrategy,
} from "./calculations/strategyLibrary";
import type { EngineCharacter } from "../../engine/types/character";
import type {
  CharacterFilterSettings,
  CharacterRarity,
  CharacterElement,
  CharacterClass,
  AttackType,
  WeaponQuality,
  AccessoryQuality,
  HangingTraitDamageBonus,
  AutoApplyWandEffects,
  StrengthEnemySettings,
  SkillLevelType,
  MaximumModeEnvironment,
  CustomEnemyEnvironmentEffect,
} from "./types";
import {
  calculateBreakthroughTraitDamageBonus,
  calculateBreakthroughTraitHealingBonus,
} from "./calculations/breakthroughTrait";

import "./StrengthCalculatorV2.css";

type StrengthData = Awaited<ReturnType<typeof loadStrengthData>>;

type CalculatedCharacterItem = {
  character: EngineCharacter;
} & ReturnType<typeof calculateCharacterStats> & {
    damage: ReturnType<typeof calculateCharacterDamage>;
  };

type CalculationWorkerResponse =
  | { type: "results"; results: CalculatedCharacterItem[] }
  | { type: "progress"; completed: number; total: number }
  | { type: "character-start"; characterName: string; completed: number; total: number }
  | {
      type: "schedule-progress";
      characterName: string;
      searchCalls: number;
      memoHits: number;
      memoEntries: number;
      transitionCount: number;
      elapsedMs: number;
      keyBuildMs: number;
      damageCalculationMs: number;
      effectApplicationMs: number;
      actionTimeCalculationMs: number;
      finalAggregationMs: number;
      branchProcessingMs: number;
      environmentApplicationMs: number;
      historyRecordsSeen: number;
      maxHistoryRecords: number;
      depthStats: string;
    }
  | { type: "character-error"; characterName: string; message: string }
  | { type: "complete" };

type EnemySelectionItem = {
  key: number;
  enemy: StrengthEnemySettings | null;
};

function getEnemyKindLabel(kind: StrengthEnemySettings["kind"]): string {
  switch (kind) {
    case "boss":
      return "BOSS";
    case "minion":
      return "小怪";
    case "bossMinion":
      return "BOSS小怪";
  }
}

// 技能類型標籤顏色
function getSkillTypeClass(type: string): string {
  switch (type) {
    case "全體攻擊":
      return "skill-type-all-attack";
    case "單體攻擊":
      return "skill-type-single-attack";
    case "全體回血":
      return "skill-type-all-healing";
    case "單體回血":
      return "skill-type-single-healing";
    case "增益效果":
      return "skill-type-buff";
    default:
      return "";
  }
}

type FilterOption<T extends string> = {
  value: T;
  label: string;
  className: string;
};

type FilterGroupProps<T extends string> = {
  title: string;
  options: FilterOption<T>[];
  selected: T[];
  onChange: (value: T) => void;
  onClear: () => void;
  showClear?: boolean;
};

const RARITY_OPTIONS: FilterOption<CharacterRarity>[] = [
  { value: "UR", label: "UR", className: "rarity-ur" },
  { value: "SSR", label: "SSR", className: "rarity-ssr" },
  { value: "SR", label: "SR", className: "rarity-sr" },
  { value: "R", label: "R", className: "rarity-r" },
];

const ELEMENT_OPTIONS: FilterOption<CharacterElement>[] = [
  { value: "水", label: "水", className: "element-water" },
  { value: "火", label: "火", className: "element-fire" },
  { value: "風", label: "風", className: "element-wind" },
  { value: "地", label: "地", className: "element-earth" },
  { value: "雷", label: "雷", className: "element-thunder" },
  { value: "光", label: "光", className: "element-light" },
  { value: "暗", label: "暗", className: "element-dark" },
];

const CLASS_OPTIONS: FilterOption<CharacterClass>[] = [
  { value: "拳", label: "拳", className: "character-class" },
  { value: "鞋", label: "鞋", className: "character-class" },
  { value: "書", label: "書", className: "character-class" },
  { value: "物杖", label: "物杖", className: "character-class" },
  { value: "魔杖", label: "魔杖", className: "character-class" },
  { value: "盾", label: "盾", className: "character-class" },
];

const ATTACK_TYPE_OPTIONS: FilterOption<AttackType>[] = [
  { value: "physical", label: "物理", className: "attack-physical" },
  { value: "magic", label: "魔法", className: "attack-magic" },
];

function FilterGroup<T extends string>({
  title,
  options,
  selected,
  onChange,
  onClear,
  showClear = true,
}: FilterGroupProps<T>) {
  return (
    <div className="strength-v2-filter-group">
      <div className="strength-v2-filter-title">{title}</div>

      <div className="strength-v2-filter-options">
        {showClear && (
          <button
            type="button"
            className={`strength-v2-filter-option ${selected.length === 0 ? "is-active" : ""}`}
            aria-pressed={selected.length === 0}
            onClick={onClear}
          >
            全部
          </button>
        )}

        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            className={`strength-v2-filter-option ${
              option.className ? `character-tag ${option.className}` : ""
            } ${selected.includes(option.value) ? "is-active" : ""}`}
            aria-pressed={selected.includes(option.value)}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function toggleFilterValue<T extends string>(selected: T[], value: T): T[] {
  return selected.includes(value)
    ? selected.filter((item) => item !== value)
    : [...selected, value];
}

type CalculationMode = "coefficient" | "selfEffects" | "maximum";

type EffectLevel = "small" | "medium" | "large";

type CalculationSnapshot = {
  filters: CharacterFilterSettings;
  calculationMode: CalculationMode;

  skillLevel: SkillLevelType;
  talentNode: number;

  weaponQuality: WeaponQuality;
  accessoryQuality: AccessoryQuality;
  hangingTraitDamageBonus: HangingTraitDamageBonus;
  autoApplyWandEffects: AutoApplyWandEffects;

  treatSelfHpConditionAsMet: boolean;

  remainingSeconds: number;
  ultimateUses: number | null;

  environmentEffects: MaximumModeEnvironment;

  enemySelections: EnemySelectionItem[];
  preferredSequencesByCharacter?: Record<string, import("./calculations/skillSchedule").ScheduledSkillKey[][]>;
};

/** 只要會改變戰鬥結果的設定不同，就視為不同策略適用條件。 */
function createStrategyConditionKey(snapshot: CalculationSnapshot): string {
  return JSON.stringify({
    calculationMode: snapshot.calculationMode,
    skillLevel: snapshot.skillLevel,
    talentNode: snapshot.talentNode,
    weaponQuality: snapshot.weaponQuality,
    accessoryQuality: snapshot.accessoryQuality,
    hangingTraitDamageBonus: snapshot.hangingTraitDamageBonus,
    autoApplyWandEffects: snapshot.autoApplyWandEffects,
    treatSelfHpConditionAsMet: snapshot.treatSelfHpConditionAsMet,
    remainingSeconds: snapshot.remainingSeconds,
    ultimateUses: snapshot.ultimateUses,
    environmentEffects: snapshot.environmentEffects,
    enemySelections: snapshot.enemySelections,
  });
}

const CALCULATION_MODES: {
  value: CalculationMode;
  label: string;
  description: string;
}[] = [
  {
    value: "coefficient",
    label: "只看係數",
    description: "不計入角色戰鬥中觸發的自身增減益效果。",
  },
  {
    value: "selfEffects",
    label: "角色自帶增減益效果",
    description: "計入角色技能及天賦在戰鬥中觸發的自身增減益效果。",
  },
  {
    value: "maximum",
    label: "自行模擬環境",
    description: "使用者自行設定環境效果，依各自持續時間與 CD 觸發。",
  },
];

const TALENT_NODE_OPTIONS = Array.from({ length: 14 }, (_, index) => index + 4);

export default function StrengthCalculatorV2() {
  const [strategyLibraryRevision, setStrategyLibraryRevision] = useState(0);
  const [showStrategyLibrary, setShowStrategyLibrary] = useState(false);
  // A/B 效能測試：關閉時只停用策略排序提示，不刪除策略資料，也不停止策略學習。
  const [useStrategySearchHints, setUseStrategySearchHints] = useState(true);
  const strategyBackupInputRef = useRef<HTMLInputElement>(null);
  const [strategyBackupMessage, setStrategyBackupMessage] = useState<string | null>(null);
  const strategyLibrary = useMemo(
    () => loadStrategyLibrary(),
    [strategyLibraryRevision],
  );
  const [data, setData] = useState<StrengthData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showTaiwanOnly, setShowTaiwanOnly] = useState(false);
  const [taiwanReleasedCharacterNames, setTaiwanReleasedCharacterNames] =
    useState<Set<string>>(() => new Set());
  const [taiwanFilterLoading, setTaiwanFilterLoading] = useState(true);
  const [taiwanFilterError, setTaiwanFilterError] = useState<string | null>(
    null,
  );
  const [taiwanFilterUnmatchedCount, setTaiwanFilterUnmatchedCount] =
    useState(0);
  // 敵人設定
  const [enemySelections, setEnemySelections] = useState<EnemySelectionItem[]>(
    [],
  );

  const [nextEnemyKey, setNextEnemyKey] = useState(1);
  const [draggedEnemyKey, setDraggedEnemyKey] = useState<number | null>(null);

  const reorderEnemy = (fromKey: number, toKey: number) => {
    if (fromKey === toKey) return;
    setEnemySelections((previous) => {
      const fromIndex = previous.findIndex((item) => item.key === fromKey);
      const toIndex = previous.findIndex((item) => item.key === toKey);
      if (fromIndex < 0 || toIndex < 0) return previous;
      const next = [...previous];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      return next;
    });
  };

  // 計算模式
  const [calculationMode, setCalculationMode] =
    useState<CalculationMode>("maximum");

  // 戰鬥排程設定
  const [remainingSeconds, setRemainingSeconds] = useState(50);

  const [ultimateUses, setUltimateUses] = useState<number | null>(null);

  // 共用技能等級：預設初始等級
  const [skillLevel, setSkillLevel] = useState<SkillLevelType>("initial");

  // 共用天賦節點：預設解鎖至天賦 5
  const [talentNode, setTalentNode] = useState(5);

  // 裝備設定：預設沿用目前計算基準資料的彩武、相同掛件、彩色飾品
  const [weaponQuality, setWeaponQuality] = useState<WeaponQuality>("rainbow");

  // 掛件傷害特性百分比，預設 15%
  const [hangingTraitDamageBonus, setHangingTraitDamageBonus] =
    useState<HangingTraitDamageBonus>(15);

  // 是否將自身生命值條件視為成立，預設開啟
  const [treatSelfHpConditionAsMet, setTreatSelfHpConditionAsMet] =
    useState(true);

  // 是否自動將杖角色套用杖的效果，預設關閉
  const [autoApplyWandEffects, setAutoApplyWandEffects] =
    useState<AutoApplyWandEffects>(false);

  const [accessoryQuality] = useState<AccessoryQuality>("rainbow");

  // 最大值模式的環境效果
  const [environmentEffects, setEnvironmentEffects] =
    useState<MaximumModeEnvironment>(() => ({
      attackIncrease: { ...DEFAULT_ENVIRONMENT.attackIncrease },
      defenseReduction: { ...DEFAULT_ENVIRONMENT.defenseReduction },
      attributeDamageIncrease: {
        ...DEFAULT_ENVIRONMENT.attributeDamageIncrease,
      },
      attributeResistanceReduction: {
        ...DEFAULT_ENVIRONMENT.attributeResistanceReduction,
      },
      speedIncrease: { ...DEFAULT_ENVIRONMENT.speedIncrease },
      criticalRateIncrease: { ...DEFAULT_ENVIRONMENT.criticalRateIncrease! },
      criticalDamageIncrease: {
        ...DEFAULT_ENVIRONMENT.criticalDamageIncrease!,
      },
      customEnemyEffects: [],
      ultimateGaugeIncrease: { ...DEFAULT_ENVIRONMENT.ultimateGaugeIncrease },
    }));

  // 篩選條件分成「正在編輯」與「已套用計算」兩份，避免每次點選都重新計算角色
  const [filters, setFilters] = useState<CharacterFilterSettings>(() => ({
    rarity: ["UR"],
    element: [...DEFAULT_CHARACTER_FILTERS.element],
    characterClass: [...DEFAULT_CHARACTER_FILTERS.characterClass],
    attackType: [...DEFAULT_CHARACTER_FILTERS.attackType],
  }));

  const [calculationSnapshot, setCalculationSnapshot] =
    useState<CalculationSnapshot | null>(null);

  const [hasCalculated, setHasCalculated] = useState(false);

  // 計算移至 Web Worker，避免大量角色排程搜尋時凍結網頁操作。
  const [calculatedCharacters, setCalculatedCharacters] = useState<
    CalculatedCharacterItem[]
  >([]);
  const [isCalculating, setIsCalculating] = useState(false);
  const [calculationProgress, setCalculationProgress] = useState({
    completed: 0,
    total: 0,
    currentCharacterName: "",
    searchCalls: 0,
    memoHits: 0,
    memoEntries: 0,
    transitionCount: 0,
    elapsedMs: 0,
      keyBuildMs: 0,
      damageCalculationMs: 0,
      effectApplicationMs: 0,
      actionTimeCalculationMs: 0,
      finalAggregationMs: 0,
      branchProcessingMs: 0,
      environmentApplicationMs: 0,
      historyRecordsSeen: 0,
      maxHistoryRecords: 0,
    depthStats: "",
  });
  const [calculationWorkerErrors, setCalculationWorkerErrors] = useState<
    string[]
  >([]);

  // 強度比較區設定
  const [comparisonTab, setComparisonTab] = useState<"damage" | "healing">(
    "damage",
  );

  // 傷害與治療各自獨立設定前幾名
  const [damageTopCount, setDamageTopCount] = useState(3);
  const [healingTopCount, setHealingTopCount] = useState(3);

  // 角色傷害比較區：左右兩名角色
  const [compareCharacterAId, setCompareCharacterAId] = useState("");

  const [compareCharacterBId, setCompareCharacterBId] = useState("");

  useEffect(() => {
    let cancelled = false;

    async function loadData() {
      try {
        setLoading(true);
        setError(null);

        const result = await loadStrengthData();

        if (!cancelled) {
          setData(result);
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : "強度計算資料載入失敗。",
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    loadData();

    return () => {
      cancelled = true;
    };
  }, []);

  // 讀取台服已推出角色名單；這份名單只控制結果顯示，不參與角色計算。
  useEffect(() => {
    let cancelled = false;

    async function loadTaiwanCharacterFilter() {
      try {
        setTaiwanFilterLoading(true);
        setTaiwanFilterError(null);

        const result = await loadTaiwanReleasedCharacterNames();

        if (!cancelled) {
          setTaiwanReleasedCharacterNames(result.characterNames);
          setTaiwanFilterUnmatchedCount(result.unmatchedCharacterCount);
        }
      } catch (err) {
        if (!cancelled) {
          setTaiwanFilterError(
            err instanceof Error ? err.message : "台服角色名單讀取失敗。",
          );
        }
      } finally {
        if (!cancelled) {
          setTaiwanFilterLoading(false);
        }
      }
    }

    loadTaiwanCharacterFilter();

    return () => {
      cancelled = true;
    };
  }, []);

  // 只依篩選條件取得角色名單；這個步驟不會執行傷害計算
  const getFilteredCharacters = useCallback(
    (selectedFilters: CharacterFilterSettings) => {
      if (!data) return [];

      const allCharacters = data.characterData.dataset.getAll();

      return allCharacters.filter((character) => {
        const matchesRarity =
          selectedFilters.rarity.length === 0 ||
          selectedFilters.rarity.some((value) => value === character.rarity);

        const matchesElement =
          selectedFilters.element.length === 0 ||
          selectedFilters.element.some((value) => value === character.element);

        const matchesClass =
          selectedFilters.characterClass.length === 0 ||
          selectedFilters.characterClass.some(
            (value) => value === character.class,
          );

        const matchesAttackType =
          selectedFilters.attackType.length === 0 ||
          (character.attackType !== undefined &&
            selectedFilters.attackType.some(
              (value) => value === character.attackType,
            ));

        return (
          matchesRarity && matchesElement && matchesClass && matchesAttackType
        );
      });
    },
    [data],
  );

  // 即時更新符合條件的人數，僅篩選名單，不計算角色傷害
  const filteredCharacters = useMemo(
    () => getFilteredCharacters(filters),
    [getFilteredCharacters, filters],
  );

  // 將耗時的角色計算交給獨立執行緒，避免主畫面因大量角色搜尋而卡住。
  useEffect(() => {
    if (!data || !calculationSnapshot || !hasCalculated) {
      return;
    }

    const appliedCharacters = getFilteredCharacters(
      calculationSnapshot.filters,
    );
    const worker = new Worker(
      new URL("./strengthCalculation.worker.ts", import.meta.url),
      { type: "module" },
    );

    setCalculatedCharacters([]);
    setCalculationWorkerErrors([]);
    setCalculationProgress({
      completed: 0,
      total: appliedCharacters.length,
      currentCharacterName: "",
      searchCalls: 0,
      memoHits: 0,
      memoEntries: 0,
      transitionCount: 0,
      elapsedMs: 0,
      keyBuildMs: 0,
      damageCalculationMs: 0,
      effectApplicationMs: 0,
      actionTimeCalculationMs: 0,
      finalAggregationMs: 0,
      historyRecordsSeen: 0,
      maxHistoryRecords: 0,
      depthStats: "",
    });
    setIsCalculating(true);

    worker.onmessage = (event: MessageEvent<CalculationWorkerResponse>) => {
      const message = event.data;

      if (message.type === "results") {
        // 將本批模擬得到的代表排程保存為「已觀察」策略。
        // 這只是搜尋引導資料，不代表該路線已被證明是最佳解。
        for (const item of message.results) {
          const schedule = item.damage.schedule;
          if (!schedule?.actions?.length) continue;
          learnCharacterStrategy({
            characterId: item.character.id,
            characterName: item.character.name,
            actionSequence: schedule.actions.map((action) => action.skillKey),
            damage: schedule.totalDamage,
            context: {
              mode: calculationSnapshot.calculationMode,
              remainingSeconds: calculationSnapshot.remainingSeconds,
              ultimateUses: calculationSnapshot.ultimateUses,
              conditionKey: createStrategyConditionKey(calculationSnapshot),
            },
          });
        }
        setStrategyLibraryRevision((revision) => revision + 1);

        setCalculatedCharacters((previous) => [
          ...previous,
          ...message.results,
        ]);
      } else if (message.type === "character-start") {
        setCalculationProgress((previous) => ({
          ...previous,
          completed: message.completed,
          total: message.total,
          currentCharacterName: message.characterName,
          searchCalls: 0,
          memoHits: 0,
          memoEntries: 0,
          transitionCount: 0,
          elapsedMs: 0,
          keyBuildMs: 0,
          damageCalculationMs: 0,
          effectApplicationMs: 0,
          actionTimeCalculationMs: 0,
          finalAggregationMs: 0,
          branchProcessingMs: 0,
          environmentApplicationMs: 0,
          historyRecordsSeen: 0,
          maxHistoryRecords: 0,
          depthStats: "",
        }));
      } else if (message.type === "progress") {
        setCalculationProgress((previous) => ({
          ...previous,
          completed: message.completed,
          total: message.total,
        }));
      } else if (message.type === "schedule-progress") {
        setCalculationProgress((previous) => ({
          ...previous,
          currentCharacterName: message.characterName,
          searchCalls: message.searchCalls,
          memoHits: message.memoHits,
          memoEntries: message.memoEntries,
          transitionCount: message.transitionCount,
          elapsedMs: message.elapsedMs,
          keyBuildMs: message.keyBuildMs,
          damageCalculationMs: message.damageCalculationMs,
          effectApplicationMs: message.effectApplicationMs,
          actionTimeCalculationMs: message.actionTimeCalculationMs,
          finalAggregationMs: message.finalAggregationMs,
          branchProcessingMs: message.branchProcessingMs,
          environmentApplicationMs: message.environmentApplicationMs,
          historyRecordsSeen: message.historyRecordsSeen,
          maxHistoryRecords: message.maxHistoryRecords,
          depthStats: message.depthStats,
        }));
      } else if (message.type === "character-error") {
        setCalculationWorkerErrors((previous) => [
          ...previous,
          `${message.characterName}：${message.message}`,
        ]);
      } else if (message.type === "complete") {
        setIsCalculating(false);
        worker.terminate();
      }
    };

    worker.onerror = (event) => {
      setCalculationWorkerErrors((previous) => [
        ...previous,
        `計算工作執行失敗：${event.message || "未知錯誤"}`,
      ]);
      setIsCalculating(false);
      worker.terminate();
    };

    worker.postMessage({
      characters: appliedCharacters,
      strengthBaseData: data.strengthBaseData,
      snapshot: calculationSnapshot,
    });

    return () => {
      worker.terminate();
    };
  }, [data, calculationSnapshot, getFilteredCharacters, hasCalculated]);

  // 台服開關只篩選已完成的計算結果。
  // SSR、SR、R 一律保留，只有 UR 依照台服推出進度篩選。
  const visibleCalculatedCharacters = useMemo(
    () =>
      showTaiwanOnly
        ? calculatedCharacters.filter(
            (item) =>
              item.character.rarity !== "UR" ||
              taiwanReleasedCharacterNames.has(item.character.name),
          )
        : calculatedCharacters,
    [calculatedCharacters, showTaiwanOnly, taiwanReleasedCharacterNames],
  );

  // 取得傷害比較區選中的兩名角色
  const compareCharacterA =
    visibleCalculatedCharacters.find(
      (item) => item.character.id === compareCharacterAId,
    ) ?? null;

  const compareCharacterB =
    visibleCalculatedCharacters.find(
      (item) => item.character.id === compareCharacterBId,
    ) ?? null;

  // 依目前比較分頁，取得需要高亮的角色
  const highlightedCharacterIds = useMemo(() => {
    const topCount =
      comparisonTab === "damage" ? damageTopCount : healingTopCount;

    // 取得所有有效的比較數值
    const scores = visibleCalculatedCharacters.flatMap((item) => {
      const value =
        comparisonTab === "damage"
          ? item.damage.schedule?.totalDamage
          : item.damage.schedule?.totalHealing;

      if (typeof value !== "number" || !Number.isFinite(value)) {
        return [];
      }

      return [
        {
          id: item.character.id,
          value,
        },
      ];
    });

    if (scores.length === 0) {
      return new Set<string>();
    }

    // 只用來判斷排名，不會改變原本角色排列順序
    const sortedScores = scores.map((item) => item.value).sort((a, b) => b - a);

    // 取得名次門檻
    const cutoffIndex = Math.min(topCount - 1, sortedScores.length - 1);
    const cutoffScore = sortedScores[cutoffIndex];

    // 同分者全部納入，因此高亮數量可能超過設定名額
    return new Set(
      scores.filter((item) => item.value >= cutoffScore).map((item) => item.id),
    );
  }, [
    visibleCalculatedCharacters,
    comparisonTab,
    damageTopCount,
    healingTopCount,
  ]);

  const formatStat = (value: unknown) => {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return "資料缺漏";
    }

    return Math.floor(value).toLocaleString("zh-TW");
  };

  // 整理排程中各技能對總傷害的期望貢獻
  const getScheduleDamageBreakdown = (
    item: (typeof calculatedCharacters)[number],
  ) => {
    const actionProbabilities = item.damage.schedule?.actionProbabilities ?? [];

    const totals = {
      normalAttack: 0,
      skill1: 0,
      skill2: 0,
      ultimate: 0,
    };

    for (const action of actionProbabilities) {
      totals[action.skillKey] += action.probability * action.expectedDamage;
    }

    return totals;
  };

  // 整理排程中各技能的期望使用次數
  const getScheduleActionCounts = (
    item: (typeof calculatedCharacters)[number],
  ) => {
    const actionProbabilities = item.damage.schedule?.actionProbabilities ?? [];

    const totals = {
      normalAttack: 0,
      skill1: 0,
      skill2: 0,
      ultimate: 0,
    };

    for (const action of actionProbabilities) {
      totals[action.skillKey] += action.probability;
    }

    return totals;
  };

  // 格式化期望使用次數，最多顯示兩位小數
  const formatUses = (value: number) => {
    return Number(value.toFixed(2)).toLocaleString("zh-TW");
  };

  // 點擊排名後，跳轉到對應角色名稱的開頭
  const scrollToCharacterDetails = (characterId: string) => {
    const target = document.getElementById(`strength-v2-detail-${characterId}`);

    if (!target) return;

    const characterName = target.querySelector("h3");

    if (!characterName) return;

    characterName.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  };

  // 從角色詳細資料返回傷害排行。
  const scrollToRanking = () => {
    const ranking = document.getElementById("strength-v2-ranking");

    ranking?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  };

  return (
    <div className="strength-v2-page">
      {loading && (
        <div className="strength-v2-message">正在載入角色與強度基準資料……</div>
      )}

      {!loading && error && (
        <div className="strength-v2-error">
          <h3>資料載入失敗</h3>
          <p>{error}</p>
        </div>
      )}

      {!loading && !error && data && (
        <>
          <section className="strength-v2-section strength-v2-character-settings">
            <h2>角色篩選與設定</h2>

            {/* 角色篩選 */}
            <div className="strength-v2-character-filters">
              <p className="strength-v2-muted">
                調整好篩選條件後，請至下方「計算結果」按下開始計算。每次更改條件都需重新計算。
              </p>

              <FilterGroup
                title="稀有度"
                options={RARITY_OPTIONS}
                selected={filters.rarity}
                onChange={(value) => {
                  setFilters((prev) => ({
                    ...prev,
                    rarity: toggleFilterValue(prev.rarity, value),
                  }));
                }}
                onClear={() => {
                  setFilters((prev) => ({
                    ...prev,
                    rarity: [],
                  }));
                }}
              />

              <FilterGroup
                title="屬性"
                options={ELEMENT_OPTIONS}
                selected={filters.element}
                onChange={(value) => {
                  setFilters((prev) => ({
                    ...prev,
                    element: [value],
                  }));
                }}
                onClear={() => {
                  setFilters((prev) => ({
                    ...prev,
                    element: [],
                  }));
                }}
              />

              <FilterGroup
                title="職業"
                showClear={false}
                options={CLASS_OPTIONS}
                selected={filters.characterClass}
                onChange={(value) => {
                  setFilters((prev) => ({
                    ...prev,
                    characterClass: toggleFilterValue(
                      prev.characterClass,
                      value,
                    ),
                  }));
                }}
                onClear={() => {
                  setFilters((prev) => ({
                    ...prev,
                    characterClass: [],
                  }));
                }}
              />

              <FilterGroup
                title="攻擊類型"
                showClear={false}
                options={ATTACK_TYPE_OPTIONS}
                selected={filters.attackType}
                onChange={(value) => {
                  setFilters((prev) => ({
                    ...prev,
                    attackType: [value],
                  }));
                }}
                onClear={() => {
                  setFilters((prev) => ({
                    ...prev,
                    attackType: [],
                  }));
                }}
              />
            </div>

            {/* 角色技能與天賦 */}
            <div className="strength-v2-character-options">
              <div className="strength-v2-setting-group">
                <h3>技能設定</h3>

                <div className="strength-v2-setting-row">
                  <label htmlFor="strength-v2-skill-level">UR技能等級</label>

                  <select
                    id="strength-v2-skill-level"
                    value={skillLevel}
                    onChange={(event) => {
                      setSkillLevel(event.target.value as SkillLevelType);
                    }}
                  >
                    <option value="initial">初始等級</option>
                    <option value="max">最大等級</option>
                  </select>
                </div>

                <p className="strength-v2-muted">
                  此設定共用所有技能。其他角色一律使用最大技能等級。
                </p>
              </div>

              <div className="strength-v2-setting-group">
                <h3>天賦設定</h3>

                <div className="strength-v2-setting-row">
                  <label htmlFor="strength-v2-talent-node">天賦解鎖節點</label>

                  <select
                    id="strength-v2-talent-node"
                    value={talentNode}
                    onChange={(event) => {
                      setTalentNode(Number(event.target.value));
                    }}
                  >
                    <option value={3}>不額外解鎖</option>

                    {TALENT_NODE_OPTIONS.map((node) => {
                      const nodeEffects =
                        data?.strengthBaseData.talentNodeBonuses.flatMap(
                          (row) =>
                            row.nodes.filter((effect) => effect.node === node),
                        ) ?? [];

                      const effectLabels = Array.from(
                        new Set(
                          nodeEffects
                            .map((effect) => {
                              const source = `${effect.stat ?? ""} ${effect.effectText ?? ""}`;
                              const sign = /降低|減少|下降|decrease/i.test(
                                source,
                              )
                                ? "−"
                                : "";
                              if (
                                /物攻|魔攻|雙攻|物理攻擊|魔法攻擊|攻擊力|攻擊提升|physicalAttack|magicAttack|attack/i.test(
                                  source,
                                )
                              )
                                return `${sign}攻擊`;
                              if (
                                /物防|魔防|雙防|物理防禦|魔法防禦|防禦力|防禦提升|physicalDefense|magicDefense|defense/i.test(
                                  source,
                                )
                              )
                                return `${sign}防禦`;
                              if (/速度|speed/i.test(source))
                                return `${sign}速度`;
                              if (/治療|治癒|healing/i.test(source))
                                return `${sign}治療`;
                              if (/暴擊率|爆擊|criticalRate/i.test(source))
                                return `${sign}爆擊率`;
                              if (
                                /暴擊傷害|爆擊傷害|爆傷|criticalDamage/i.test(
                                  source,
                                )
                              )
                                return `${sign}暴擊傷害`;
                              if (/屬性強化|elementDamage/i.test(source))
                                return `${sign}屬性傷害`;
                              if (/剋屬抵抗|resistance/i.test(source))
                                return `${sign}剋屬抗性`;
                              if (/生命|health|HP/i.test(source))
                                return `${sign}生命`;
                              if (/傷害|damage/i.test(source))
                                return `${sign}傷害`;
                              if (/異常抵抗|damage/i.test(source))
                                return `${sign}異常抵抗`;
                              if (/爆擊抵抗|damage/i.test(source))
                                return `${sign}爆擊抵抗`;
                              return "";
                            })
                            .filter(Boolean),
                        ),
                      );

                      const manualEffectLabels: Partial<
                        Record<number, string>
                      > = {
                        6: " （普攻）",
                        9: " （一技能）",
                        12: " （二技能）",
                        15: " （必殺技）",
                      };

                      const effectSuffix =
                        manualEffectLabels[node] ??
                        (effectLabels.length > 0
                          ? ` （${effectLabels.join("／")}）`
                          : "");

                      return (
                        <option key={node} value={node}>
                          天賦 {node}
                          {effectSuffix}
                        </option>
                      );
                    })}
                  </select>
                </div>

                <p className="strength-v2-muted">
                  選擇節點若超出角色實際擁有的節點，
                  會以該角色的最大節點來計算。
                </p>
              </div>
              {/* 自身生命值條件 */}
              <div className="strength-v2-conditional-rule">
                <label>
                  <input
                    type="checkbox"
                    checked={treatSelfHpConditionAsMet}
                    onChange={(event) => {
                      setTreatSelfHpConditionAsMet(event.target.checked);
                    }}
                  />
                  將自身生命值條件視為成立
                </label>

                <p>開啟後，有生命條件的技能一律採用達成後的倍率。</p>
              </div>
            </div>

            {/* 角色裝備設定 */}
            <div className="strength-v2-character-equipment">
              <h3>裝備與掛件設定</h3>

              <div className="strength-v2-equipment-grid">
                <div className="strength-v2-equipment-field">
                  <label htmlFor="strength-v2-weapon-quality">武器品質</label>

                  <select
                    id="strength-v2-weapon-quality"
                    value={weaponQuality}
                    onChange={(event) => {
                      setWeaponQuality(event.target.value as WeaponQuality);
                    }}
                  >
                    <option value="gold">金色武器</option>
                    <option value="rainbow">彩色武器</option>
                  </select>
                </div>

                <div className="strength-v2-equipment-field">
                  <label htmlFor="strength-v2-hanging-bonus">掛件特性</label>

                  <select
                    id="strength-v2-hanging-bonus"
                    value={hangingTraitDamageBonus}
                    onChange={(event) => {
                      setHangingTraitDamageBonus(
                        Number(event.target.value) as HangingTraitDamageBonus,
                      );
                    }}
                  >
                    <option value={15}>15%</option>
                    <option value={10}>10%</option>
                    <option value={8}>8%</option>
                    <option value={5}>5%</option>
                  </select>
                </div>
              </div>

              <div className="strength-v2-conditional-rule">
                <label>
                  <input
                    type="checkbox"
                    checked={autoApplyWandEffects}
                    onChange={(event) => {
                      setAutoApplyWandEffects(event.target.checked);
                    }}
                  />
                  是否將杖角色套用杖掛件的對應效果
                </label>

                <p>開啟後，物杖與魔杖會將掛件特性由傷害特性轉為治癒特性。</p>
              </div>
            </div>
          </section>

          {data.status.warnings.length > 0 && (
            <section className="strength-v2-section">
              <h2>資料檢查提醒</h2>

              <p>目前有 {data.status.warnings.length} 項提醒</p>

              <ul className="strength-v2-warning-list">
                {data.status.warnings.map((warning, index) => (
                  <li key={`${warning.source}-${index}`}>
                    <strong>{warning.source}</strong>
                    <p>{warning.message}</p>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="strength-v2-section">
            <h2>計算設定</h2>

            {/* 計算模式 */}
            <div className="strength-v2-setting-group">
              <h3>計算模式</h3>

              <div className="strength-v2-mode-options">
                {CALCULATION_MODES.map((mode) => (
                  <button
                    key={mode.value}
                    type="button"
                    className={`strength-v2-mode-option ${
                      calculationMode === mode.value ? "is-active" : ""
                    }`}
                    aria-pressed={calculationMode === mode.value}
                    onClick={() => setCalculationMode(mode.value)}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>

              <p className="strength-v2-muted">
                {
                  CALCULATION_MODES.find(
                    (mode) => mode.value === calculationMode,
                  )?.description
                }
              </p>
            </div>

            {/* 戰鬥排程設定 */}
            <div className="strength-v2-setting-group">
              <h3>戰鬥條件</h3>

              <div className="strength-v2-setting-row">
                <label htmlFor="strength-v2-remaining-seconds">
                  第三波剩餘時間（秒）
                </label>

                <input
                  id="strength-v2-remaining-seconds"
                  type="number"
                  min="0"
                  step="1"
                  value={remainingSeconds}
                  onChange={(event) => {
                    const value = Number(event.target.value);

                    if (Number.isFinite(value) && value >= 0) {
                      setRemainingSeconds(Math.floor(value));
                    }
                  }}
                />
              </div>

              <div className="strength-v2-setting-row">
                <label htmlFor="strength-v2-ultimate-uses">
                  必殺技使用次數
                </label>

                <input
                  id="strength-v2-ultimate-uses"
                  type="number"
                  min="0"
                  step="1"
                  placeholder="不限制"
                  value={ultimateUses ?? ""}
                  onChange={(event) => {
                    const value = event.target.value;

                    if (value === "") {
                      setUltimateUses(null);
                      return;
                    }

                    const number = Number(value);

                    if (Number.isFinite(number) && number >= 0) {
                      setUltimateUses(Math.floor(number));
                    }
                  }}
                />
              </div>

              <p className="strength-v2-muted">
                留空代表依必殺值累積自動計算，會計入技能與天賦提供的必殺值；
                輸入數字則固定必殺技施放次數，不再依必殺值判斷。此設定套用至所有角色。
              </p>
            </div>

            {/* 最大值模式專用環境效果 */}
            {calculationMode === "maximum" && (
              <div className="strength-v2-setting-group strength-v2-environment-settings">
                <h3>環境效果</h3>

                <p className="strength-v2-muted">
                  每項效果會依照各自設定的持續時間與 CD 重複觸發。
                </p>

                {/* 攻擊提升 */}
                <div className="strength-v2-environment-row">
                  <label>
                    <input
                      type="checkbox"
                      checked={environmentEffects.attackIncrease.enabled}
                      onChange={(event) => {
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          attackIncrease: {
                            ...prev.attackIncrease,
                            enabled: event.target.checked,
                          },
                        }));
                      }}
                    />
                    攻擊提升（大幅）
                  </label>

                  <label>
                    持續時間
                    <select
                      value={environmentEffects.attackIncrease.durationSeconds}
                      onChange={(event) => {
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          attackIncrease: {
                            ...prev.attackIncrease,
                            durationSeconds: Number(event.target.value) as
                              | 10
                              | 15
                              | 20,
                          },
                        }));
                      }}
                    >
                      <option value={10}>10 秒</option>
                      <option value={15}>15 秒</option>
                      <option value={20}>20 秒</option>
                    </select>
                  </label>

                  <label>
                    CD
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={environmentEffects.attackIncrease.cooldownSeconds}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (
                          event.target.value !== "" &&
                          Number.isFinite(value) &&
                          value > 0
                        ) {
                          setEnvironmentEffects((prev) => ({
                            ...prev,
                            attackIncrease: {
                              ...prev.attackIncrease,
                              cooldownSeconds: Math.max(1, Math.round(value)),
                            },
                          }));
                        }
                      }}
                    />
                    秒
                  </label>
                </div>

                {/* 防禦降低 */}
                <div className="strength-v2-environment-row">
                  <label>
                    <input
                      type="checkbox"
                      checked={environmentEffects.defenseReduction.enabled}
                      onChange={(event) => {
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          defenseReduction: {
                            ...prev.defenseReduction,
                            enabled: event.target.checked,
                          },
                        }));
                      }}
                    />
                    防禦降低（大幅）
                  </label>

                  <div className="strength-v2-env-target-controls">
                    <label>
                      目標
                      <select
                        value={
                          environmentEffects.defenseReduction.targetScope ??
                          "all"
                        }
                        onChange={(event) =>
                          setEnvironmentEffects((prev) => ({
                            ...prev,
                            defenseReduction: {
                              ...prev.defenseReduction,
                              targetScope: event.target.value as
                                | "all"
                                | "specific",
                              targetEnemyId:
                                event.target.value === "all"
                                  ? null
                                  : (prev.defenseReduction.targetEnemyId ??
                                    (String(
                                      enemySelections.find(
                                        (entry) => entry.enemy,
                                      )?.key ?? "",
                                    ) ||
                                      null)),
                            },
                          }))
                        }
                      >
                        <option value="all">全體</option>
                        <option value="specific">指定敵人</option>
                      </select>
                    </label>
                    {environmentEffects.defenseReduction.targetScope ===
                      "specific" &&
                      enemySelections.some((entry) => entry.enemy) && (
                        <label>
                          指定敵人
                          <select
                            value={
                              environmentEffects.defenseReduction
                                .targetEnemyId ?? ""
                            }
                            onChange={(event) =>
                              setEnvironmentEffects((prev) => ({
                                ...prev,
                                defenseReduction: {
                                  ...prev.defenseReduction,
                                  targetEnemyId: event.target.value || null,
                                },
                              }))
                            }
                          >
                            <option value="">選擇敵人</option>
                            {enemySelections.map((entry, index) =>
                              entry.enemy ? (
                                <option
                                  key={entry.key}
                                  value={String(entry.key)}
                                >
                                  {entry.enemy.name}（敵人 {index + 1}）
                                </option>
                              ) : null,
                            )}
                          </select>
                        </label>
                      )}
                  </div>

                  <label>
                    持續時間
                    <select
                      value={
                        environmentEffects.defenseReduction.durationSeconds
                      }
                      onChange={(event) => {
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          defenseReduction: {
                            ...prev.defenseReduction,
                            durationSeconds: Number(event.target.value) as
                              | 15
                              | 20,
                          },
                        }));
                      }}
                    >
                      <option value={15}>15 秒</option>
                      <option value={20}>20 秒</option>
                    </select>
                  </label>

                  <label>
                    CD
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={
                        environmentEffects.defenseReduction.cooldownSeconds
                      }
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (
                          event.target.value !== "" &&
                          Number.isFinite(value) &&
                          value > 0
                        ) {
                          setEnvironmentEffects((prev) => ({
                            ...prev,
                            defenseReduction: {
                              ...prev.defenseReduction,
                              cooldownSeconds: Math.max(1, Math.round(value)),
                            },
                          }));
                        }
                      }}
                    />
                    秒
                  </label>
                </div>

                {/* 屬性傷害提升 */}
                <div className="strength-v2-environment-row">
                  <label>
                    <input
                      type="checkbox"
                      checked={
                        environmentEffects.attributeDamageIncrease.enabled
                      }
                      onChange={(event) => {
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          attributeDamageIncrease: {
                            ...prev.attributeDamageIncrease,
                            enabled: event.target.checked,
                          },
                        }));
                      }}
                    />
                    屬性傷害提升
                  </label>

                  <select
                    value={environmentEffects.attributeDamageIncrease.magnitude}
                    onChange={(event) => {
                      setEnvironmentEffects((prev) => ({
                        ...prev,
                        attributeDamageIncrease: {
                          ...prev.attributeDamageIncrease,
                          magnitude: event.target.value as EffectLevel,
                        },
                      }));
                    }}
                  >
                    <option value="small">小幅 20%</option>
                    <option value="medium">中幅 40%</option>
                    <option value="large">大幅 60%</option>
                  </select>

                  <label>
                    持續時間
                    <select
                      value={
                        environmentEffects.attributeDamageIncrease
                          .durationSeconds
                      }
                      onChange={(event) => {
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          attributeDamageIncrease: {
                            ...prev.attributeDamageIncrease,
                            durationSeconds: Number(event.target.value) as
                              | 15
                              | 20,
                          },
                        }));
                      }}
                    >
                      <option value={15}>15 秒</option>
                      <option value={20}>20 秒</option>
                    </select>
                  </label>

                  <label>
                    CD
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={
                        environmentEffects.attributeDamageIncrease
                          .cooldownSeconds
                      }
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (
                          event.target.value !== "" &&
                          Number.isFinite(value) &&
                          value > 0
                        ) {
                          setEnvironmentEffects((prev) => ({
                            ...prev,
                            attributeDamageIncrease: {
                              ...prev.attributeDamageIncrease,
                              cooldownSeconds: Math.max(1, Math.round(value)),
                            },
                          }));
                        }
                      }}
                    />
                    秒
                  </label>
                </div>

                {/* 屬性抗性降低 */}
                <div className="strength-v2-environment-row">
                  <label>
                    <input
                      type="checkbox"
                      checked={
                        environmentEffects.attributeResistanceReduction.enabled
                      }
                      onChange={(event) => {
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          attributeResistanceReduction: {
                            ...prev.attributeResistanceReduction,
                            enabled: event.target.checked,
                          },
                        }));
                      }}
                    />
                    屬性抗性降低
                  </label>

                  <div className="strength-v2-env-target-controls">
                    <label>
                      目標
                      <select
                        value={
                          environmentEffects.attributeResistanceReduction
                            .targetScope ?? "all"
                        }
                        onChange={(event) =>
                          setEnvironmentEffects((prev) => ({
                            ...prev,
                            attributeResistanceReduction: {
                              ...prev.attributeResistanceReduction,
                              targetScope: event.target.value as
                                | "all"
                                | "specific",
                              targetEnemyId:
                                event.target.value === "all"
                                  ? null
                                  : (prev.attributeResistanceReduction
                                      .targetEnemyId ??
                                    (String(
                                      enemySelections.find(
                                        (entry) => entry.enemy,
                                      )?.key ?? "",
                                    ) ||
                                      null)),
                            },
                          }))
                        }
                      >
                        <option value="all">全體</option>
                        <option value="specific">指定敵人</option>
                      </select>
                    </label>
                    {environmentEffects.attributeResistanceReduction
                      .targetScope === "specific" &&
                      enemySelections.some((entry) => entry.enemy) && (
                        <label>
                          指定敵人
                          <select
                            value={
                              environmentEffects.attributeResistanceReduction
                                .targetEnemyId ?? ""
                            }
                            onChange={(event) =>
                              setEnvironmentEffects((prev) => ({
                                ...prev,
                                attributeResistanceReduction: {
                                  ...prev.attributeResistanceReduction,
                                  targetEnemyId: event.target.value || null,
                                },
                              }))
                            }
                          >
                            <option value="">選擇敵人</option>
                            {enemySelections.map((entry, index) =>
                              entry.enemy ? (
                                <option
                                  key={entry.key}
                                  value={String(entry.key)}
                                >
                                  {entry.enemy.name}（敵人 {index + 1}）
                                </option>
                              ) : null,
                            )}
                          </select>
                        </label>
                      )}
                  </div>

                  <select
                    value={
                      environmentEffects.attributeResistanceReduction.magnitude
                    }
                    onChange={(event) => {
                      setEnvironmentEffects((prev) => ({
                        ...prev,
                        attributeResistanceReduction: {
                          ...prev.attributeResistanceReduction,
                          magnitude: event.target.value as EffectLevel,
                        },
                      }));
                    }}
                  >
                    <option value="small">小幅 20%</option>
                    <option value="medium">中幅 30%</option>
                    <option value="large">大幅 40%</option>
                  </select>

                  <label>
                    持續時間
                    <select
                      value={
                        environmentEffects.attributeResistanceReduction
                          .durationSeconds
                      }
                      onChange={(event) => {
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          attributeResistanceReduction: {
                            ...prev.attributeResistanceReduction,
                            durationSeconds: Number(event.target.value) as
                              | 15
                              | 20,
                          },
                        }));
                      }}
                    >
                      <option value={15}>15 秒</option>
                      <option value={20}>20 秒</option>
                    </select>
                  </label>

                  <label>
                    CD
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={
                        environmentEffects.attributeResistanceReduction
                          .cooldownSeconds
                      }
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (
                          event.target.value !== "" &&
                          Number.isFinite(value) &&
                          value > 0
                        ) {
                          setEnvironmentEffects((prev) => ({
                            ...prev,
                            attributeResistanceReduction: {
                              ...prev.attributeResistanceReduction,
                              cooldownSeconds: Math.max(1, Math.round(value)),
                            },
                          }));
                        }
                      }}
                    />
                    秒
                  </label>
                </div>

                {/* 速度提升 */}
                <div className="strength-v2-environment-row">
                  <label>
                    <input
                      type="checkbox"
                      checked={environmentEffects.speedIncrease.enabled}
                      onChange={(event) => {
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          speedIncrease: {
                            ...prev.speedIncrease,
                            enabled: event.target.checked,
                          },
                        }));
                      }}
                    />
                    速度提升
                  </label>

                  <select
                    value={environmentEffects.speedIncrease.magnitude}
                    onChange={(event) => {
                      setEnvironmentEffects((prev) => ({
                        ...prev,
                        speedIncrease: {
                          ...prev.speedIncrease,
                          magnitude: event.target.value as EffectLevel,
                        },
                      }));
                    }}
                  >
                    <option value="small">小幅 20%</option>
                    <option value="medium">中幅 40%</option>
                    <option value="large">大幅 60%</option>
                  </select>

                  <label>
                    持續時間
                    <select
                      value={environmentEffects.speedIncrease.durationSeconds}
                      onChange={(event) => {
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          speedIncrease: {
                            ...prev.speedIncrease,
                            durationSeconds: Number(event.target.value) as
                              | 10
                              | 15
                              | 20,
                          },
                        }));
                      }}
                    >
                      <option value={10}>10 秒</option>
                      <option value={15}>15 秒</option>
                      <option value={20}>20 秒</option>
                    </select>
                  </label>

                  <label>
                    CD
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={environmentEffects.speedIncrease.cooldownSeconds}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (
                          event.target.value !== "" &&
                          Number.isFinite(value) &&
                          value > 0
                        ) {
                          setEnvironmentEffects((prev) => ({
                            ...prev,
                            speedIncrease: {
                              ...prev.speedIncrease,
                              cooldownSeconds: Math.max(1, Math.round(value)),
                            },
                          }));
                        }
                      }}
                    />
                    秒
                  </label>
                </div>

                {/* 必殺槽增加：開場立即觸發，之後依 CD 重複增加 */}
                <div className="strength-v2-environment-row">
                  <label>
                    <input
                      type="checkbox"
                      checked={environmentEffects.ultimateGaugeIncrease.enabled}
                      onChange={(event) =>
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          ultimateGaugeIncrease: {
                            ...prev.ultimateGaugeIncrease,
                            enabled: event.target.checked,
                          },
                        }))
                      }
                    />
                    必殺槽增加
                  </label>
                  <label>
                    增加量
                    <select
                      value={
                        environmentEffects.ultimateGaugeIncrease.percentage
                      }
                      onChange={(event) =>
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          ultimateGaugeIncrease: {
                            ...prev.ultimateGaugeIncrease,
                            percentage: Number(event.target.value) as 20 | 40,
                          },
                        }))
                      }
                    >
                      <option value={20}>20%</option>
                      <option value={40}>40%</option>
                    </select>
                  </label>
                  <label>
                    CD
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={
                        environmentEffects.ultimateGaugeIncrease.cooldownSeconds
                      }
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (
                          event.target.value !== "" &&
                          Number.isFinite(value) &&
                          value > 0
                        ) {
                          setEnvironmentEffects((prev) => ({
                            ...prev,
                            ultimateGaugeIncrease: {
                              ...prev.ultimateGaugeIncrease,
                              cooldownSeconds: Math.max(1, Math.round(value)),
                            },
                          }));
                        }
                      }}
                    />
                    秒
                  </label>
                </div>
                {/* 暴擊率提升 */}
                <div className="strength-v2-environment-row">
                  <label>
                    <input
                      type="checkbox"
                      checked={
                        environmentEffects.criticalRateIncrease?.enabled ??
                        false
                      }
                      onChange={(event) =>
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          criticalRateIncrease: {
                            ...prev.criticalRateIncrease!,
                            enabled: event.target.checked,
                          },
                        }))
                      }
                    />
                    暴擊率提升
                  </label>
                  <select
                    value={
                      environmentEffects.criticalRateIncrease?.magnitude ??
                      "medium"
                    }
                    onChange={(event) =>
                      setEnvironmentEffects((prev) => ({
                        ...prev,
                        criticalRateIncrease: {
                          ...prev.criticalRateIncrease!,
                          magnitude: event.target.value as EffectLevel,
                        },
                      }))
                    }
                  >
                    <option value="small">20%</option>
                    <option value="medium">30%</option>
                    <option value="large">40%</option>
                  </select>
                  <label>
                    持續時間{" "}
                    <select
                      value={
                        environmentEffects.criticalRateIncrease
                          ?.durationSeconds ?? 10
                      }
                      onChange={(event) =>
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          criticalRateIncrease: {
                            ...prev.criticalRateIncrease!,
                            durationSeconds: Number(event.target.value) as
                              | 10
                              | 15
                              | 20,
                          },
                        }))
                      }
                    >
                      <option value={10}>10 秒</option>
                      <option value={15}>15 秒</option>
                      <option value={20}>20 秒</option>
                    </select>
                  </label>
                  <label>
                    CD{" "}
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={
                        environmentEffects.criticalRateIncrease
                          ?.cooldownSeconds ?? 16
                      }
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (
                          event.target.value !== "" &&
                          Number.isFinite(value) &&
                          value > 0
                        )
                          setEnvironmentEffects((prev) => ({
                            ...prev,
                            criticalRateIncrease: {
                              ...prev.criticalRateIncrease!,
                              cooldownSeconds: Math.max(1, Math.round(value)),
                            },
                          }));
                      }}
                    />{" "}
                    秒
                  </label>
                </div>

                {/* 暴擊傷害提升 */}
                <div className="strength-v2-environment-row">
                  <label>
                    <input
                      type="checkbox"
                      checked={
                        environmentEffects.criticalDamageIncrease?.enabled ??
                        false
                      }
                      onChange={(event) =>
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          criticalDamageIncrease: {
                            ...prev.criticalDamageIncrease!,
                            enabled: event.target.checked,
                          },
                        }))
                      }
                    />
                    暴擊傷害提升
                  </label>
                  <select
                    value={
                      environmentEffects.criticalDamageIncrease?.magnitude ??
                      "medium"
                    }
                    onChange={(event) =>
                      setEnvironmentEffects((prev) => ({
                        ...prev,
                        criticalDamageIncrease: {
                          ...prev.criticalDamageIncrease!,
                          magnitude: event.target.value as EffectLevel,
                        },
                      }))
                    }
                  >
                    <option value="small">40%</option>
                    <option value="medium">60%</option>
                    <option value="large">80%</option>
                  </select>
                  <label>
                    持續時間{" "}
                    <select
                      value={
                        environmentEffects.criticalDamageIncrease
                          ?.durationSeconds ?? 10
                      }
                      onChange={(event) =>
                        setEnvironmentEffects((prev) => ({
                          ...prev,
                          criticalDamageIncrease: {
                            ...prev.criticalDamageIncrease!,
                            durationSeconds: Number(event.target.value) as
                              | 10
                              | 15
                              | 20,
                          },
                        }))
                      }
                    >
                      <option value={10}>10 秒</option>
                      <option value={15}>15 秒</option>
                      <option value={20}>20 秒</option>
                    </select>
                  </label>
                  <label>
                    CD{" "}
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={
                        environmentEffects.criticalDamageIncrease
                          ?.cooldownSeconds ?? 16
                      }
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (
                          event.target.value !== "" &&
                          Number.isFinite(value) &&
                          value > 0
                        )
                          setEnvironmentEffects((prev) => ({
                            ...prev,
                            criticalDamageIncrease: {
                              ...prev.criticalDamageIncrease!,
                              cooldownSeconds: Math.max(1, Math.round(value)),
                            },
                          }));
                      }}
                    />{" "}
                    秒
                  </label>
                </div>

                {/* 可自行新增的敵方減益效果 */}
                <div className="strength-v2-custom-environment-list">
                  <button
                    type="button"
                    className="strength-v2-button"
                    onClick={() =>
                      setEnvironmentEffects((prev) => ({
                        ...prev,
                        customEnemyEffects: [
                          ...(prev.customEnemyEffects ?? []),
                          {
                            id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                            type: "defenseReduction",
                            enabled: true,
                            magnitude: "medium",
                            durationSeconds: 15,
                            cooldownSeconds: 16,
                            targetScope: "all",
                            targetEnemyId: null,
                          },
                        ],
                      }))
                    }
                  >
                    ＋ 新增減益效果
                  </button>
                  {(environmentEffects.customEnemyEffects ?? []).map((item) => (
                    <div
                      className="strength-v2-environment-row strength-v2-custom-environment-row"
                      key={item.id}
                    >
                      <select
                        aria-label="效果類型"
                        value={item.type}
                        onChange={(event) =>
                          setEnvironmentEffects((prev) => ({
                            ...prev,
                            customEnemyEffects: (
                              prev.customEnemyEffects ?? []
                            ).map((effect) =>
                              effect.id === item.id
                                ? {
                                    ...effect,
                                    type: event.target
                                      .value as CustomEnemyEnvironmentEffect["type"],
                                  }
                                : effect,
                            ),
                          }))
                        }
                      >
                        <option value="defenseReduction">防禦降低</option>
                        <option value="attributeResistanceReduction">
                          屬性抗性降低
                        </option>
                      </select>
                      <label>
                        幅度
                        <select
                          value={item.magnitude}
                          onChange={(event) =>
                            setEnvironmentEffects((prev) => ({
                              ...prev,
                              customEnemyEffects: (
                                prev.customEnemyEffects ?? []
                              ).map((effect) =>
                                effect.id === item.id
                                  ? {
                                      ...effect,
                                      magnitude: event.target
                                        .value as CustomEnemyEnvironmentEffect["magnitude"],
                                    }
                                  : effect,
                              ),
                            }))
                          }
                        >
                          <option value="small">20%</option>
                          <option value="medium">30%</option>
                          <option value="large">40%</option>
                        </select>
                      </label>
                      <label>
                        持續時間
                        <select
                          value={item.durationSeconds}
                          onChange={(event) =>
                            setEnvironmentEffects((prev) => ({
                              ...prev,
                              customEnemyEffects: (
                                prev.customEnemyEffects ?? []
                              ).map((effect) =>
                                effect.id === item.id
                                  ? {
                                      ...effect,
                                      durationSeconds: Number(
                                        event.target.value,
                                      ) as 15 | 20,
                                    }
                                  : effect,
                              ),
                            }))
                          }
                        >
                          <option value={15}>15 秒</option>
                          <option value={20}>20 秒</option>
                        </select>
                      </label>
                      <label>
                        CD
                        <input
                          type="number"
                          min="1"
                          step="1"
                          value={item.cooldownSeconds}
                          onChange={(event) => {
                            const value = Number(event.target.value);
                            if (
                              event.target.value !== "" &&
                              Number.isFinite(value) &&
                              value > 0
                            ) {
                              setEnvironmentEffects((prev) => ({
                                ...prev,
                                customEnemyEffects: (
                                  prev.customEnemyEffects ?? []
                                ).map((effect) =>
                                  effect.id === item.id
                                    ? {
                                        ...effect,
                                        cooldownSeconds: Math.max(
                                          1,
                                          Math.round(value),
                                        ),
                                      }
                                    : effect,
                                ),
                              }));
                            }
                          }}
                        />
                        秒
                      </label>
                      <div className="strength-v2-env-target-controls">
                        <label>
                          目標
                          <select
                            value={item.targetScope}
                            onChange={(event) =>
                              setEnvironmentEffects((prev) => ({
                                ...prev,
                                customEnemyEffects: (
                                  prev.customEnemyEffects ?? []
                                ).map((effect) =>
                                  effect.id === item.id
                                    ? {
                                        ...effect,
                                        targetScope: event.target.value as
                                          | "all"
                                          | "specific",
                                        targetEnemyId:
                                          event.target.value === "all"
                                            ? null
                                            : (effect.targetEnemyId ??
                                              (String(
                                                enemySelections.find(
                                                  (entry) => entry.enemy,
                                                )?.key ?? "",
                                              ) ||
                                                null)),
                                      }
                                    : effect,
                                ),
                              }))
                            }
                          >
                            <option value="all">全體</option>
                            <option value="specific">指定敵人</option>
                          </select>
                        </label>
                        {item.targetScope === "specific" &&
                          enemySelections.some((entry) => entry.enemy) && (
                            <label>
                              敵人
                              <select
                                value={item.targetEnemyId ?? ""}
                                onChange={(event) =>
                                  setEnvironmentEffects((prev) => ({
                                    ...prev,
                                    customEnemyEffects: (
                                      prev.customEnemyEffects ?? []
                                    ).map((effect) =>
                                      effect.id === item.id
                                        ? {
                                            ...effect,
                                            targetEnemyId:
                                              event.target.value || null,
                                          }
                                        : effect,
                                    ),
                                  }))
                                }
                              >
                                <option value="">選擇敵人</option>
                                {enemySelections.map((entry, index) =>
                                  entry.enemy ? (
                                    <option
                                      key={entry.key}
                                      value={String(entry.key)}
                                    >
                                      {entry.enemy.name}（敵人 {index + 1}）
                                    </option>
                                  ) : null,
                                )}
                              </select>
                            </label>
                          )}
                      </div>
                      <button
                        type="button"
                        className="strength-v2-env-delete-button"
                        onClick={() =>
                          setEnvironmentEffects((prev) => ({
                            ...prev,
                            customEnemyEffects: (
                              prev.customEnemyEffects ?? []
                            ).filter((effect) => effect.id !== item.id),
                          }))
                        }
                      >
                        刪除
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
          <section className="strength-v2-section strength-v2-enemy-section">
            <h2>敵人設定</h2>

            <p className="strength-v2-muted">
              新增敵人後，從資料庫選擇敵人。
              每個資料框代表一隻敵人，可以重複選擇相同敵人。
            </p>

            {enemySelections.map((item, index) => (
              <div
                className={`strength-v2-setting-group strength-v2-enemy-item ${draggedEnemyKey === item.key ? "is-dragging" : ""}`}
                key={item.key}
                draggable
                onDragStart={(event) => {
                  setDraggedEnemyKey(item.key);
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", String(item.key));
                }}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault();
                  const fromKey = Number(
                    event.dataTransfer.getData("text/plain"),
                  );
                  if (Number.isFinite(fromKey)) reorderEnemy(fromKey, item.key);
                  setDraggedEnemyKey(null);
                }}
                onDragEnd={() => setDraggedEnemyKey(null)}
              >
                <div className="strength-v2-setting-row">
                  <h3>
                    <span
                      className="strength-v2-enemy-drag-handle"
                      aria-hidden="true"
                    >
                      ⠿
                    </span>{" "}
                    敵人 {index + 1}
                  </h3>

                  <button
                    type="button"
                    onClick={() => {
                      setEnemySelections((prev) =>
                        prev.filter((enemy) => enemy.key !== item.key),
                      );
                    }}
                  >
                    刪除
                  </button>
                </div>

                <div className="strength-v2-equipment-field">
                  <select
                    id={`strength-v2-enemy-${item.key}`}
                    value={item.enemy?.id ?? ""}
                    onChange={(event) => {
                      const selectedMonster = data.monsterData.find(
                        (monster) => monster.id === event.target.value,
                      );

                      setEnemySelections((prev) =>
                        prev.map((enemy) =>
                          enemy.key === item.key
                            ? {
                                ...enemy,
                                enemy: selectedMonster
                                  ? {
                                      id: selectedMonster.id,
                                      name: selectedMonster.name,
                                      kind: selectedMonster.kind,
                                      defenseType: selectedMonster.defenseType,
                                      maxHp: selectedMonster.maxHp,
                                    }
                                  : null,
                              }
                            : enemy,
                        ),
                      );
                    }}
                  >
                    <option value="">請選擇敵人</option>

                    {data.monsterData.map((monster) => (
                      <option key={monster.id} value={monster.id}>
                        {monster.name}
                      </option>
                    ))}
                  </select>
                </div>

                {item.enemy && (
                  <div className="strength-v2-result-stats">
                    <div className="strength-v2-result-stat">
                      <span>敵人種類</span>
                      <strong>{getEnemyKindLabel(item.enemy.kind)}</strong>
                    </div>

                    <div className="strength-v2-result-stat">
                      <span>防禦類型</span>
                      <strong>{item.enemy.defenseType}</strong>
                    </div>

                    <div className="strength-v2-result-stat">
                      <span>HP 上限</span>
                      <strong>
                        {item.enemy.maxHp === null
                          ? "無限"
                          : formatStat(item.enemy.maxHp)}
                      </strong>
                    </div>
                  </div>
                )}
              </div>
            ))}

            <button
              type="button"
              onClick={() => {
                setEnemySelections((prev) => [
                  ...prev,
                  {
                    key: nextEnemyKey,
                    enemy: null,
                  },
                ]);

                setNextEnemyKey((prev) => prev + 1);
              }}
            >
              ＋ 新增敵人
            </button>
          </section>

          <section className="strength-v2-section">
            <h2>計算結果</h2>

            <p className="strength-v2-muted">
              每次更改條件都需要按下開始計算（重新計算）。
            </p>

            <div className="strength-v2-result-actions">
              <div className="strength-v2-result-summary">
                當前符合條件：{filteredCharacters.length} 名角色
              </div>

              <button
                type="button"
                className="strength-v2-calculate-button"
                onClick={() => {
                  setCalculationSnapshot({
                    filters: {
                      rarity: [...filters.rarity],
                      element: [...filters.element],
                      characterClass: [...filters.characterClass],
                      attackType: [...filters.attackType],
                    },

                    calculationMode,

                    skillLevel,
                    talentNode,

                    weaponQuality,
                    accessoryQuality,
                    hangingTraitDamageBonus,
                    autoApplyWandEffects,

                    treatSelfHpConditionAsMet,

                    remainingSeconds,
                    ultimateUses,

                    environmentEffects: { ...environmentEffects },

                    enemySelections: enemySelections.map((item) => ({
                      ...item,
                      enemy: item.enemy ? { ...item.enemy } : null,
                    })),
                    preferredSequencesByCharacter: useStrategySearchHints
                      ? Object.fromEntries(
                      filteredCharacters.map((character) => [
                        character.id,
                        getPreferredSequences(loadStrategyLibrary(), character.id, {
                          mode: calculationMode,
                          remainingSeconds,
                          ultimateUses,
                          conditionKey: createStrategyConditionKey({
                            filters: {
                              rarity: [...filters.rarity],
                              element: [...filters.element],
                              characterClass: [...filters.characterClass],
                              attackType: [...filters.attackType],
                            },
                            calculationMode,
                            skillLevel,
                            talentNode,
                            weaponQuality,
                            accessoryQuality,
                            hangingTraitDamageBonus,
                            autoApplyWandEffects,
                            treatSelfHpConditionAsMet,
                            remainingSeconds,
                            ultimateUses,
                            environmentEffects: { ...environmentEffects },
                            enemySelections: enemySelections.map((item) => ({
                              ...item,
                              enemy: item.enemy ? { ...item.enemy } : null,
                            })),
                          }),
                        }),
                      ]),
                    )
                      : {},
                  });

                  setHasCalculated(true);
                }}
              >
                {hasCalculated ? "重新計算" : "開始計算"}
              </button>
            </div>

            <div className="strength-v2-setting-group" style={{ marginTop: 16 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                <div>
                  <h3 style={{ marginBottom: 4 }}>策略庫管理</h3>
                  <p className="strength-v2-muted" style={{ margin: 0 }}>
                    已保存 {strategyLibrary.strategies.length} 條路線；「已驗證」代表你已人工確認，不代表已數學證明為最佳解。
                  </p>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 8, marginTop: 8, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={useStrategySearchHints}
                      onChange={(event) => setUseStrategySearchHints(event.currentTarget.checked)}
                    />
                    使用策略搜尋提示（效能 A/B 測試開關）
                  </label>
                  <p className="strength-v2-muted" style={{ margin: "4px 0 0" }}>
                    關閉只會停用搜尋排序提示，不會刪除策略或停止自動學習；重新計算後才會套用。
                  </p>
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button type="button" onClick={() => {
                    const content = exportStrategyLibraryJson();
                    const blob = new Blob([content], { type: "application/json;charset=utf-8" });
                    const url = URL.createObjectURL(blob);
                    const anchor = document.createElement("a");
                    anchor.href = url;
                    anchor.download = `夢樂園策略庫備份_${new Date().toISOString().slice(0, 10)}.json`;
                    document.body.appendChild(anchor);
                    anchor.click();
                    anchor.remove();
                    URL.revokeObjectURL(url);
                    setStrategyBackupMessage("策略備份已匯出。");
                  }}>匯出備份</button>
                  <button type="button" onClick={() => strategyBackupInputRef.current?.click()}>匯入備份</button>
                  <input
                    ref={strategyBackupInputRef}
                    type="file"
                    accept=".json,application/json"
                    style={{ display: "none" }}
                    onChange={async (event) => {
                      const file = event.currentTarget.files?.[0];
                      event.currentTarget.value = "";
                      if (!file) return;
                      try {
                        const raw = await file.text();
                        const mode = window.confirm(`要合併備份與目前策略嗎？

按「確定」＝合併（保留目前策略）
按「取消」＝取代（以備份內容覆蓋目前策略）`);
                        if (!mode && !window.confirm("取代會覆蓋目前策略庫，建議先匯出備份。確定要取代嗎？")) return;
                        const result = importStrategyLibraryJson(raw, mode ? "merge" : "replace");
                        setStrategyLibraryRevision((revision) => revision + 1);
                        setStrategyBackupMessage(`匯入完成：新增 ${result.added} 條、更新 ${result.updated} 條，目前共 ${result.total} 條策略。`);
                      } catch (error) {
                        setStrategyBackupMessage(error instanceof Error ? `匯入失敗：${error.message}` : "匯入失敗：備份檔無法讀取。");
                      }
                    }}
                  />
                  <button type="button" onClick={() => setShowStrategyLibrary((value) => !value)}>
                    {showStrategyLibrary ? "收起策略" : "管理策略"}
                  </button>
                </div>
              </div>

              {strategyBackupMessage && (
                <p className="strength-v2-muted" role="status" style={{ margin: "8px 0 0" }}>{strategyBackupMessage}</p>
              )}

              {showStrategyLibrary && (
                <div style={{ display: "grid", gap: 10, marginTop: 12 }}>
                  {strategyLibrary.strategies.length === 0 && (
                    <p className="strength-v2-muted">目前尚無保存的角色策略。完成角色模擬後會自動累積觀察路線。</p>
                  )}
                  {strategyLibrary.strategies
                    .slice()
                    .sort((a, b) => b.updatedAt - a.updatedAt)
                    .map((strategy) => (
                      <div key={strategy.id} style={{ border: "1px solid var(--border-color, #ddd)", borderRadius: 8, padding: 12 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
                          <div style={{ minWidth: 0, flex: "1 1 240px" }}>
                            <strong>{strategy.label}</strong>
                            <div className="strength-v2-muted" style={{ marginTop: 4 }}>
                              {strategy.confidence === "validated" ? "已驗證（人工標記）" : "已觀察"}・樣本 {strategy.sampleCount} 次・最高觀察傷害 {strategy.bestDamage === null ? "—" : Math.round(strategy.bestDamage).toLocaleString()}
                            </div>
                            <div className="strength-v2-muted" style={{ marginTop: 4 }}>
                              路線：{strategy.actionSequence.join(" → ")}
                            </div>
                            {strategy.validationNote && (
                              <div className="strength-v2-muted" style={{ marginTop: 4 }}>驗證備註：{strategy.validationNote}</div>
                            )}
                          </div>
                          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                            {strategy.confidence === "validated" ? (
                              <button type="button" onClick={() => { resetStoredStrategyValidation(strategy.id); setStrategyLibraryRevision((revision) => revision + 1); }}>退回觀察</button>
                            ) : (
                              <button type="button" onClick={() => {
                                const note = window.prompt("請輸入驗證依據（例如：已在相同條件下重複測試）", "");
                                if (note === null) return;
                                validateStoredStrategy(strategy.id, note);
                                setStrategyLibraryRevision((revision) => revision + 1);
                              }}>標記已驗證</button>
                            )}
                            <button type="button" onClick={() => {
                              if (!window.confirm("確定刪除此策略？刪除後無法復原。")) return;
                              deleteStoredStrategy(strategy.id);
                              setStrategyLibraryRevision((revision) => revision + 1);
                            }}>刪除</button>
                          </div>
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </div>

            {isCalculating && (
              <p className="strength-v2-calculation-progress" role="status">
                正在背景計算：{calculationProgress.currentCharacterName || "準備中"}
                （已完成 {calculationProgress.completed}／{calculationProgress.total}）
                {calculationProgress.searchCalls > 0 && (
                  <>
                    <br />排程搜尋：{calculationProgress.searchCalls.toLocaleString()} 個狀態，
                    快取命中 {calculationProgress.memoHits.toLocaleString()} 次，
                    分支轉移 {calculationProgress.transitionCount.toLocaleString()} 次
                    （{(calculationProgress.elapsedMs / 1000).toFixed(1)} 秒）
                    <br />耗時拆分：狀態鍵 {calculationProgress.keyBuildMs.toFixed(1)} ms、
                    傷害／治療回呼 {calculationProgress.damageCalculationMs.toFixed(1)} ms、
                    效果套用 {calculationProgress.effectApplicationMs.toFixed(1)} ms、
                    行動時間 {calculationProgress.actionTimeCalculationMs.toFixed(1)} ms、
                    分支處理 {calculationProgress.branchProcessingMs.toFixed(1)} ms、
                    環境效果 {calculationProgress.environmentApplicationMs.toFixed(1)} ms、
                    最終彙總 {calculationProgress.finalAggregationMs.toFixed(1)} ms、
                    其他流程 {Math.max(0, calculationProgress.elapsedMs - calculationProgress.keyBuildMs - calculationProgress.damageCalculationMs - calculationProgress.effectApplicationMs - calculationProgress.actionTimeCalculationMs - calculationProgress.branchProcessingMs - calculationProgress.environmentApplicationMs - calculationProgress.finalAggregationMs).toFixed(1)} ms
                    <br />效果歷史紀錄：累計讀取 {calculationProgress.historyRecordsSeen.toLocaleString()} 筆，
                    單一狀態最多 {calculationProgress.maxHistoryRecords.toLocaleString()} 筆
                    {calculationProgress.depthStats && (
                      <>
                        <br />行動深度拆分：{calculationProgress.depthStats}
                      </>
                    )}
                  </>
                )}
              </p>
            )}

            {calculationWorkerErrors.length > 0 && (
              <div className="strength-v2-result-warnings">
                {calculationWorkerErrors.map((message, index) => (
                  <p key={`${index}-${message}`}>{message}</p>
                ))}
              </div>
            )}

            {/* 角色總計比較區 */}
            {calculatedCharacters.length > 0 && (
              <div className="strength-v2-comparison" id="strength-v2-ranking">
                <h3>總傷害／治療排行</h3>

                {/* 傷害／治療分頁 */}
                <div className="strength-v2-comparison-tabs">
                  <button
                    type="button"
                    className={comparisonTab === "damage" ? "is-active" : ""}
                    aria-pressed={comparisonTab === "damage"}
                    onClick={() => setComparisonTab("damage")}
                  >
                    傷害
                  </button>

                  <button
                    type="button"
                    className={comparisonTab === "healing" ? "is-active" : ""}
                    aria-pressed={comparisonTab === "healing"}
                    onClick={() => setComparisonTab("healing")}
                  >
                    治療
                  </button>
                </div>

                {/* 排名標記與台服角色顯示設定 */}
                <div className="strength-v2-comparison-setting">
                  <div className="strength-v2-top-count-setting">
                    <label htmlFor="strength-v2-comparison-top">
                      標記前幾名
                    </label>

                    <select
                      id="strength-v2-comparison-top"
                      value={
                        comparisonTab === "damage"
                          ? damageTopCount
                          : healingTopCount
                      }
                      onChange={(event) => {
                        const value = Number(event.target.value);

                        if (comparisonTab === "damage") {
                          setDamageTopCount(value);
                        } else {
                          setHealingTopCount(value);
                        }
                      }}
                    >
                      {[1, 2, 3, 4, 5].map((count) => (
                        <option key={count} value={count}>
                          前 {count} 名
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="strength-v2-taiwan-filter-setting">
                    <span className="strength-v2-taiwan-filter-label">
                      只顯示台服已推出UR
                    </span>
                    <button
                      type="button"
                      className={`strength-v2-toggle-switch ${showTaiwanOnly ? "is-active" : ""}`}
                      role="switch"
                      aria-checked={showTaiwanOnly}
                      aria-label="只顯示台服已推出角色"
                      disabled={
                        taiwanFilterLoading || Boolean(taiwanFilterError)
                      }
                      onClick={() => setShowTaiwanOnly((previous) => !previous)}
                    >
                      <span className="strength-v2-toggle-switch-thumb" />
                    </button>
                  </div>
                </div>

                {taiwanFilterError && (
                  <p
                    className="strength-v2-taiwan-filter-message"
                    role="status"
                  >
                    台服角色篩選暫時無法使用：{taiwanFilterError}
                  </p>
                )}
                {!taiwanFilterLoading &&
                  !taiwanFilterError &&
                  taiwanFilterUnmatchedCount > 0 && (
                    <p
                      className="strength-v2-taiwan-filter-message"
                      role="status"
                    >
                      有 {taiwanFilterUnmatchedCount}{" "}
                      名角色尚未能對應活動推出日期，開啟篩選時會先隱藏這些角色。
                    </p>
                  )}

                {/* 角色比較清單 */}
                <div className="strength-v2-comparison-list">
                  {visibleCalculatedCharacters.length === 0 ? (
                    <div className="strength-v2-empty">
                      目前沒有符合顯示條件的角色。
                    </div>
                  ) : (
                    visibleCalculatedCharacters.map((item) => {
                      const value =
                        comparisonTab === "damage"
                          ? item.damage.schedule?.totalDamage
                          : item.damage.schedule?.totalHealing;

                      const isHighlighted = highlightedCharacterIds.has(
                        item.character.id,
                      );

                      const rarityClass =
                        RARITY_OPTIONS.find(
                          (option) => option.value === item.character.rarity,
                        )?.className ?? "";

                      const elementClass =
                        ELEMENT_OPTIONS.find(
                          (option) => option.value === item.character.element,
                        )?.className ?? "";

                      const classClass =
                        CLASS_OPTIONS.find(
                          (option) => option.value === item.character.class,
                        )?.className ?? "";

                      return (
                        <div
                          className={`strength-v2-comparison-row ${
                            isHighlighted ? "is-highlighted" : ""
                          }`}
                          key={item.character.id}
                          role="button"
                          tabIndex={0}
                          style={{ cursor: "pointer" }}
                          onClick={() =>
                            scrollToCharacterDetails(item.character.id)
                          }
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              scrollToCharacterDetails(item.character.id);
                            }
                          }}
                        >
                          {/* 左側：角色名稱與標籤 */}
                          <div className="strength-v2-comparison-character">
                            <strong>{item.character.name}</strong>

                            <span className={`character-tag ${rarityClass}`}>
                              {item.character.rarity}
                            </span>

                            <span className={`character-tag ${elementClass}`}>
                              {item.character.element}
                            </span>

                            <span className={`character-tag ${classClass}`}>
                              {item.character.class}
                            </span>
                          </div>

                          {/* 右側：總傷害或總治療 */}
                          <strong className="strength-v2-comparison-value">
                            {typeof value === "number" && Number.isFinite(value)
                              ? Math.round(value).toLocaleString("zh-TW")
                              : "無法計算"}
                          </strong>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}
            {/* 角色傷害比較區 */}
            {calculatedCharacters.length > 0 && (
              <div
                className="strength-v2-character-comparison"
                id="strength-v2-character-comparison"
              >
                <h3>角色傷害比較</h3>

                <p>選擇兩名角色，查看總傷害與各技能傷害貢獻的差異。</p>

                {/* 角色選擇 */}
                <div className="strength-v2-character-comparison-selects">
                  <label>
                    角色 A
                    <select
                      value={compareCharacterAId}
                      onChange={(event) =>
                        setCompareCharacterAId(event.target.value)
                      }
                    >
                      <option value="">請選擇角色</option>

                      {visibleCalculatedCharacters.map((item) => (
                        <option
                          key={item.character.id}
                          value={item.character.id}
                        >
                          {item.character.name}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label>
                    角色 B
                    <select
                      value={compareCharacterB?.character.id ?? ""}
                      onChange={(event) =>
                        setCompareCharacterBId(event.target.value)
                      }
                    >
                      <option value="">請選擇角色</option>

                      {visibleCalculatedCharacters.map((item) => (
                        <option
                          key={item.character.id}
                          value={item.character.id}
                        >
                          {item.character.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                {/* 比較結果 */}
                {compareCharacterA && compareCharacterB ? (
                  <div className="strength-v2-character-comparison-results">
                    <div className="strength-v2-character-comparison-names">
                      <strong>{compareCharacterA.character.name}</strong>
                      <span>VS</span>
                      <strong>{compareCharacterB.character.name}</strong>
                    </div>

                    <div className="strength-v2-character-comparison-table">
                      {(() => {
                        const countsA =
                          getScheduleActionCounts(compareCharacterA);
                        const countsB =
                          getScheduleActionCounts(compareCharacterB);

                        const totalUsesA = Object.values(countsA).reduce(
                          (sum, value) => sum + value,
                          0,
                        );

                        const totalUsesB = Object.values(countsB).reduce(
                          (sum, value) => sum + value,
                          0,
                        );

                        return [
                          {
                            label: "總傷害",
                            valueA:
                              compareCharacterA.damage.schedule?.totalDamage,
                            valueB:
                              compareCharacterB.damage.schedule?.totalDamage,
                            usesA: totalUsesA,
                            usesB: totalUsesB,
                          },
                          {
                            label: "必殺技",
                            valueA:
                              getScheduleDamageBreakdown(compareCharacterA)
                                .ultimate,
                            valueB:
                              getScheduleDamageBreakdown(compareCharacterB)
                                .ultimate,
                            usesA: countsA.ultimate,
                            usesB: countsB.ultimate,
                          },
                          {
                            label: "二技能",
                            valueA:
                              getScheduleDamageBreakdown(compareCharacterA)
                                .skill2,
                            valueB:
                              getScheduleDamageBreakdown(compareCharacterB)
                                .skill2,
                            usesA: countsA.skill2,
                            usesB: countsB.skill2,
                          },
                          {
                            label: "一技能",
                            valueA:
                              getScheduleDamageBreakdown(compareCharacterA)
                                .skill1,
                            valueB:
                              getScheduleDamageBreakdown(compareCharacterB)
                                .skill1,
                            usesA: countsA.skill1,
                            usesB: countsB.skill1,
                          },
                          {
                            label: "普通攻擊",
                            valueA:
                              getScheduleDamageBreakdown(compareCharacterA)
                                .normalAttack,
                            valueB:
                              getScheduleDamageBreakdown(compareCharacterB)
                                .normalAttack,
                            usesA: countsA.normalAttack,
                            usesB: countsB.normalAttack,
                          },
                        ].map((row) => {
                          const valueA =
                            typeof row.valueA === "number" &&
                            Number.isFinite(row.valueA)
                              ? row.valueA
                              : null;

                          const valueB =
                            typeof row.valueB === "number" &&
                            Number.isFinite(row.valueB)
                              ? row.valueB
                              : null;

                          const difference =
                            valueA !== null && valueB !== null
                              ? valueA - valueB
                              : null;

                          return (
                            <div
                              className="strength-v2-character-comparison-row"
                              key={row.label}
                            >
                              <span className="strength-v2-character-comparison-label">
                                {row.label}
                              </span>

                              <div className="strength-v2-character-comparison-values">
                                <strong
                                  className={
                                    difference !== null && difference > 0
                                      ? "is-a-winner"
                                      : ""
                                  }
                                >
                                  <span className="strength-v2-comparison-damage-number">
                                    {formatStat(valueA)}
                                  </span>
                                  {row.label !== "總傷害" && (
                                    <span className="strength-v2-comparison-uses">
                                      （{formatUses(row.usesA)}次）
                                    </span>
                                  )}
                                </strong>

                                {row.label === "總傷害" ? null : (
                                  <span className="strength-v2-character-comparison-difference">
                                    {difference === null
                                      ? "無法比較"
                                      : difference > 0
                                        ? `${compareCharacterA.character.name} 高出 ${formatStat(Math.abs(difference))}`
                                        : difference < 0
                                          ? `${compareCharacterB.character.name} 高出 ${formatStat(Math.abs(difference))}`
                                          : "兩名角色傷害相同"}
                                  </span>
                                )}

                                <strong
                                  className={
                                    difference !== null && difference < 0
                                      ? "is-b-winner"
                                      : ""
                                  }
                                >
                                  <span className="strength-v2-comparison-damage-number">
                                    {formatStat(valueB)}
                                  </span>
                                  {row.label !== "總傷害" && (
                                    <span className="strength-v2-comparison-uses">
                                      （{formatUses(row.usesB)}次）
                                    </span>
                                  )}
                                </strong>
                              </div>
                            </div>
                          );
                        });
                      })()}
                    </div>
                  </div>
                ) : (
                  <div className="strength-v2-empty">請先選擇兩名角色。</div>
                )}
              </div>
            )}
            {!hasCalculated ? null : calculatedCharacters.length === 0 ? (
              <div className="strength-v2-empty">
                沒有符合目前已套用篩選條件的角色。
              </div>
            ) : visibleCalculatedCharacters.length === 0 ? (
              <div className="strength-v2-empty">
                目前沒有符合顯示條件的角色。
              </div>
            ) : (
              <div className="strength-v2-result-list">
                {visibleCalculatedCharacters.map((item) => (
                  <article
                    className="strength-v2-result-character"
                    key={item.character.id}
                    id={`strength-v2-detail-${item.character.id}`}
                  >
                    <div className="strength-v2-result-heading">
                      <div>
                        <h3>{item.character.name}</h3>
                        <p>
                          {item.character.rarity}／{item.character.element}／
                          {item.character.class}／
                          {item.character.attackType === "physical"
                            ? "物理"
                            : item.character.attackType === "magic"
                              ? "魔法"
                              : "攻擊類型未確認"}
                          {item.character.maxBreakthroughTrait?.trim() && (
                            <>／{item.character.maxBreakthroughTrait}</>
                          )}
                        </p>
                      </div>

                      <span>天賦計算至第 {item.effectiveNode} 節點</span>
                    </div>

                    <div className="strength-v2-result-navigation">
                      <button
                        type="button"
                        className="strength-v2-button strength-v2-back-ranking-button"
                        onClick={scrollToRanking}
                      >
                        回到傷害排行
                      </button>
                    </div>
                    <details className="strength-v2-panel-details">
                      <summary>排程傷害拆解</summary>

                      <div className="strength-v2-panel-groups">
                        <section className="strength-v2-panel-group strength-v2-panel-group-primary">
                          <h4>總傷害</h4>

                          <div className="strength-v2-panel-group-stats">
                            <div className="strength-v2-result-stat">
                              <span>排名採用的排程總傷害</span>
                              <strong>
                                {formatStat(item.damage.schedule?.totalDamage)}
                              </strong>
                            </div>

                            <div className="strength-v2-result-stat">
                              <span>各技能貢獻合計</span>
                              <strong>
                                {formatStat(
                                  Object.values(
                                    getScheduleDamageBreakdown(item),
                                  ).reduce((sum, value) => sum + value, 0),
                                )}
                              </strong>
                            </div>
                          </div>
                        </section>

                        <section className="strength-v2-panel-group">
                          <h4>各技能傷害貢獻</h4>

                          <div className="strength-v2-panel-group-stats">
                            <div className="strength-v2-result-stat">
                              <span>
                                必殺技（
                                {formatUses(
                                  getScheduleActionCounts(item).ultimate,
                                )}{" "}
                                次）
                              </span>
                              <strong>
                                {formatStat(
                                  getScheduleDamageBreakdown(item).ultimate,
                                )}
                              </strong>
                            </div>

                            <div className="strength-v2-result-stat">
                              <span>
                                二技能（
                                {formatUses(
                                  getScheduleActionCounts(item).skill2,
                                )}{" "}
                                次）
                              </span>
                              <strong>
                                {formatStat(
                                  getScheduleDamageBreakdown(item).skill2,
                                )}
                              </strong>
                            </div>

                            <div className="strength-v2-result-stat">
                              <span>
                                一技能（
                                {formatUses(
                                  getScheduleActionCounts(item).skill1,
                                )}{" "}
                                次）
                              </span>
                              <strong>
                                {formatStat(
                                  getScheduleDamageBreakdown(item).skill1,
                                )}
                              </strong>
                            </div>

                            <div className="strength-v2-result-stat">
                              <span>
                                普通攻擊（
                                {formatUses(
                                  getScheduleActionCounts(item).normalAttack,
                                )}{" "}
                                次）
                              </span>
                              <strong>
                                {formatStat(
                                  getScheduleDamageBreakdown(item).normalAttack,
                                )}
                              </strong>
                            </div>
                          </div>
                        </section>
                      </div>
                    </details>

                    <details className="strength-v2-panel-details">
                      <summary>角色面板</summary>

                      <div className="strength-v2-panel-groups">
                        {/* 核心能力 */}
                        <section className="strength-v2-panel-group strength-v2-panel-group-primary">
                          <h4>核心能力</h4>
                          <div className="strength-v2-panel-group-stats">
                            <div className="strength-v2-result-stat">
                              <span>
                                {item.character.attackType === "physical"
                                  ? "物理攻擊"
                                  : "魔法攻擊"}
                              </span>
                              <strong>
                                {formatStat(
                                  item.character.attackType === "physical"
                                    ? item.stats.physicalAttack
                                    : item.stats.magicAttack,
                                )}
                              </strong>
                            </div>

                            <div className="strength-v2-result-stat">
                              <span>治療</span>
                              <strong>{formatStat(item.stats.healing)}</strong>
                            </div>
                          </div>
                        </section>

                        {/* 戰鬥屬性 */}
                        <section className="strength-v2-panel-group">
                          <h4>戰鬥屬性</h4>
                          <div className="strength-v2-panel-group-stats">
                            <div className="strength-v2-result-stat">
                              <span>暴擊率</span>
                              <strong>
                                {formatStat(
                                  typeof item.stats.criticalRate === "number"
                                    ? item.stats.criticalRate * 100
                                    : item.stats.criticalRate,
                                )}
                                %
                              </strong>
                            </div>

                            <div className="strength-v2-result-stat">
                              <span>暴擊傷害</span>
                              <strong>
                                {formatStat(
                                  typeof item.stats.criticalDamage === "number"
                                    ? item.stats.criticalDamage * 100
                                    : item.stats.criticalDamage,
                                )}
                                %
                              </strong>
                            </div>
                          </div>
                        </section>

                        {/* 角色特性 */}
                        <section className="strength-v2-panel-group">
                          <h4>角色特性</h4>
                          <div className="strength-v2-panel-group-stats">
                            <div className="strength-v2-result-stat">
                              <span>角色傷害特性</span>
                              <strong>
                                {formatStat(
                                  calculateBreakthroughTraitDamageBonus(
                                    item.character.maxBreakthroughTrait,
                                    item.character.element ?? "",
                                    item.character.attackType ?? "",
                                  ),
                                )}
                                %
                              </strong>
                            </div>

                            <div className="strength-v2-result-stat">
                              <span>角色治療特性</span>
                              <strong>
                                {formatStat(
                                  calculateBreakthroughTraitHealingBonus(
                                    item.character.maxBreakthroughTrait,
                                  ),
                                )}
                                %
                              </strong>
                            </div>
                          </div>
                        </section>

                        {/* 其他加成 */}
                        <section className="strength-v2-panel-group">
                          <h4>其他加成</h4>
                          <div className="strength-v2-panel-group-stats">
                            <div className="strength-v2-result-stat">
                              <span>掛件傷害特性</span>
                              <strong>
                                {formatStat(item.hangingTraitDamageBonus)}%
                              </strong>
                            </div>

                            <div className="strength-v2-result-stat">
                              <span>掛件治癒特性</span>
                              <strong>
                                {formatStat(item.hangingTraitHealingBonus)}%
                              </strong>
                            </div>

                            <div className="strength-v2-result-stat">
                              <span>天賦傷害特性</span>
                              <strong>
                                {formatStat(
                                  item.additionalStats.attributeBoost ?? 0,
                                )}
                                %
                              </strong>
                            </div>

                            <div className="strength-v2-result-stat">
                              <span>武器傷害加成</span>
                              <strong>
                                {formatStat(
                                  typeof item.weaponDamageBonus === "number"
                                    ? item.weaponDamageBonus * 100
                                    : item.weaponDamageBonus,
                                )}
                                %
                              </strong>
                            </div>
                          </div>
                        </section>
                      </div>
                    </details>

                    <div className="strength-v2-character-trait">
                      <strong>技能資訊</strong>

                      {[
                        {
                          label: "必殺技",
                          type: item.character.ultimate.type,
                          info: {
                            ...item.character.ultimate[
                              item.character.rarity === "UR"
                                ? skillLevel
                                : "max"
                            ],
                            effectText:
                              item.damage.ultimate.skillEffects.effectText,
                            cooldown: item.damage.ultimate.cooldown,
                          },
                          result: item.damage.ultimate,
                          healing: item.damage.ultimate.healing,
                          showCooldown: false,
                        },
                        {
                          label: "二技能",
                          type: item.character.skill2.type,
                          info: {
                            ...item.character.skill2[
                              item.character.rarity === "UR"
                                ? skillLevel
                                : "max"
                            ],
                            effectText:
                              item.damage.skill2.skillEffects.effectText,
                            cooldown: item.damage.skill2.cooldown,
                          },
                          result: item.damage.skill2,
                          healing: item.damage.skill2.healing,
                          showCooldown: true,
                        },
                        {
                          label: "一技能",
                          type: item.character.skill1.type,
                          info: {
                            ...item.character.skill1[
                              item.character.rarity === "UR"
                                ? skillLevel
                                : "max"
                            ],
                            effectText:
                              item.damage.skill1.skillEffects.effectText,
                            cooldown: item.damage.skill1.cooldown,
                          },
                          result: item.damage.skill1,
                          healing: item.damage.skill1.healing,
                          showCooldown: true,
                        },
                        {
                          label: "普攻",
                          type: "",
                          info: null,
                          result: item.damage.normalAttack,
                          healing: null,
                          showCooldown: false,
                        },
                      ].map((skill) => (
                        <div
                          className="strength-v2-result-skill"
                          key={skill.label}
                        >
                          {/* 技能名稱與類型 */}
                          <div className="strength-v2-skill-heading">
                            <strong>{skill.label}</strong>

                            {skill.type && (
                              <span
                                className={`strength-v2-skill-type-tag ${getSkillTypeClass(skill.type)}`}
                              >
                                {skill.type}
                              </span>
                            )}
                          </div>

                          {/* 技能基本資訊 */}
                          <div className="strength-v2-skill-basic">
                            {skill.type !== "增益效果" && (
                              <div className="strength-v2-result-stat">
                                <span>技能倍率</span>
                                <strong>
                                  {formatStat(skill.result.coefficient)}%
                                </strong>
                              </div>
                            )}

                            {skill.info && (
                              <>
                                {skill.showCooldown && (
                                  <div className="strength-v2-result-stat">
                                    <span>冷卻時間</span>
                                    <strong>
                                      {skill.info.cooldown
                                        ? `${skill.info.cooldown} 秒`
                                        : "尚未確認"}
                                    </strong>
                                  </div>
                                )}

                                <div className="strength-v2-skill-effect">
                                  <span>技能效果</span>
                                  <p>
                                    {(skill.result as any).skillEffects
                                      ?.effectLines?.length > 0
                                      ? (
                                          skill.result as any
                                        ).skillEffects.effectLines.map(
                                          (
                                            line: {
                                              text: string;
                                              source: "skill" | "talent";
                                              talentNode?: number;
                                            },
                                            index: number,
                                          ) => (
                                            <span
                                              className="strength-v2-skill-effect-line"
                                              key={`${skill.label}-${index}`}
                                            >
                                              {line.text}
                                              {line.source === "talent" &&
                                              line.talentNode
                                                ? `（天賦${line.talentNode}）`
                                                : ""}
                                            </span>
                                          ),
                                        )
                                      : skill.info.effectText ||
                                        skill.info.originalEffectText ||
                                        "無"}
                                  </p>
                                </div>
                              </>
                            )}
                          </div>

                          {/* 傷害／治療計算明細 */}
                          <details className="strength-v2-skill-calculation">
                            <summary>計算明細</summary>

                            <div className="strength-v2-result-stats">
                              {skill.result.damage &&
                                (skill.result.damage.normalDamage !== null ||
                                  skill.result.damage.criticalDamage !== null ||
                                  skill.result.damage.expectedDamage !==
                                    null) && (
                                  <>
                                    <div className="strength-v2-result-stat">
                                      <span>普通傷害</span>
                                      <strong>
                                        {formatStat(
                                          skill.result.damage?.normalDamage,
                                        )}
                                      </strong>
                                    </div>
                                    <div className="strength-v2-result-stat">
                                      <span>暴擊傷害</span>
                                      <strong>
                                        {formatStat(
                                          skill.result.damage?.criticalDamage,
                                        )}
                                      </strong>
                                    </div>
                                    <div className="strength-v2-result-stat">
                                      <span>期望傷害</span>
                                      <strong>
                                        {formatStat(
                                          skill.result.damage?.expectedDamage,
                                        )}
                                      </strong>
                                    </div>
                                  </>
                                )}
                              {skill.healing !== null && (
                                <div className="strength-v2-result-stat">
                                  <span>治療量</span>
                                  <strong>
                                    {formatStat(skill.healing.healing)}
                                  </strong>
                                </div>
                              )}
                            </div>
                          </details>
                        </div>
                      ))}
                    </div>

                    {item.warnings.length > 0 && (
                      <div className="strength-v2-result-warnings">
                        <strong>此角色的資料提醒</strong>
                        <ul>
                          {item.warnings.map((warning, index) => (
                            <li key={`${item.character.id}-warning-${index}`}>
                              {warning}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </article>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
