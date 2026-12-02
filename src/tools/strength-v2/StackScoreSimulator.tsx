import { useEffect, useRef, useState } from "react";
import type { EngineCharacter } from "../../engine/types/character";
import { loadStrengthData } from "./data/loadStrengthData";
import { calculateCharacterStats } from "./calculations/characterStats";
import {
  calculateBreakthroughTraitDamageBonus,
  calculateBreakthroughTraitHealingBonus,
  getBreakthroughUltimateGaugeMultiplier,
} from "./calculations/breakthroughTrait";
import { getSkillEffectsWithTalent } from "./calculations/effects";
import { getEffectiveTalentNode } from "./calculations/talent";
import {
  createTeamMemberScheduleInput,
  type TeamCombatMemberConfig,
} from "./calculations/teamCombat";
import type {
  TeamSimulationInput,
  TeamSimulationResult,
} from "./calculations/teamSimulation";
import type {
  TeamBossSettings,
  TeamEnemyOpeningEffect,
} from "./calculations/teamBattle";
import { DEFAULT_ENVIRONMENT } from "./settings";
import type { StrengthBaseDataV2 } from "./data/strengthBaseAdapter";
import type {
  CharacterClass,
  CharacterElement,
  CharacterRarity,
  HangingTraitDamageBonus,
  WeaponQuality,
  StrengthEnemySettings,
  TalentNodeSelection,
  CharacterCombatStats,
} from "./types";
import "./StackScoreSimulator.css";

type SkillKey = "normalAttack" | "skill1" | "skill2" | "ultimate";
type SkillLevel = "initial" | "max";
type HangingTraitSelection = HangingTraitDamageBonus | "jingyan";

type SkillSetting = {
  level: SkillLevel;
  multiplier: string;
  customMultiplier: boolean;
};

type CharacterSetting = {
  talentNode: number;
  applyTalent: boolean;
  nonSameTrait: boolean;
  treatSelfHpConditionAsMet: boolean;
  skill1PreCastSeconds: string;
  skill2PreCastSeconds: string;
  weaponQuality: WeaponQuality;
  hangingTraitDamageBonus: HangingTraitSelection;
  autoApplyWandEffects: boolean;
  initialUltimateGauge: number;
  minimumHealingCastsEnabled: boolean;
  minimumHealingCasts: number;
  skills: Record<SkillKey, SkillSetting>;
};

type CharacterFilters = {
  rarity: CharacterRarity[];
  element: CharacterElement[];
  characterClass: CharacterClass[];
};

type SavedStackScoreSettings = {
  version: 1;
  slotFilters: CharacterFilters[];
  slotSearch: string[];
  team: (string | null)[];
  settings: (CharacterSetting | null)[];
  duration: number;
  selectedEnemyIds: string[];
  enemyOpeningEffects: Record<string, TeamEnemyOpeningEffect[]>;
  bossSettings: TeamBossSettings;
};

const STACK_SCORE_STORAGE_KEY = "dreamland-stack-score-simulator-v1";

function loadSavedStackScoreSettings(): SavedStackScoreSettings | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(STACK_SCORE_STORAGE_KEY);
    if (!raw) return null;

    const saved = JSON.parse(raw) as Partial<SavedStackScoreSettings>;
    if (
      saved.version !== 1 ||
      !Array.isArray(saved.slotFilters) ||
      !Array.isArray(saved.slotSearch) ||
      !Array.isArray(saved.team) ||
      !Array.isArray(saved.settings) ||
      typeof saved.duration !== "number" ||
      !Array.isArray(saved.selectedEnemyIds) ||
      !saved.enemyOpeningEffects ||
      !saved.bossSettings
    ) {
      return null;
    }

    return saved as SavedStackScoreSettings;
  } catch {
    return null;
  }
}

const rarityOptions: CharacterRarity[] = ["UR", "SSR", "SR", "R"];
const elementOptions: CharacterElement[] = [
  "水",
  "火",
  "風",
  "地",
  "雷",
  "光",
  "暗",
];
const classOptions: CharacterClass[] = ["拳", "鞋", "書", "物杖", "魔杖", "盾"];

const skillLabels: Record<SkillKey, string> = {
  normalAttack: "普通攻擊",
  skill1: "一技能",
  skill2: "二技能",
  ultimate: "必殺技",
};

function toggle<T extends string>(values: T[], value: T): T[] {
  return values.includes(value)
    ? values.filter((item) => item !== value)
    : [...values, value];
}

function getLoggedSkillDamage(
  result: TeamSimulationResult,
  characterId: string,
  skillKey: SkillKey,
): number {
  return result.battleLog.reduce((total, entry) => {
    if (entry.type !== "character") return total;
    return entry.characterId === characterId && entry.skillKey === skillKey
      ? total + entry.effectiveDamage
      : total;
  }, 0);
}

function getSkillLabel(skillKey: SkillKey): string {
  return skillLabels[skillKey];
}

function getDefaultMultiplier(
  character: EngineCharacter,
  key: SkillKey,
  level: SkillLevel,
): string {
  if (key === "normalAttack") {
    return String(character.normalAttack[level] ?? 0);
  }

  return character[key][level].coefficient ?? "";
}

function formatMultiplierPercent(value: string): string {
  const parsed = Number(value);
  return value.trim() !== "" && Number.isFinite(parsed)
    ? String(Math.round(parsed * 100))
    : "";
}

function getSkillTalentCoefficientBonus(
  character: EngineCharacter,
  key: SkillKey,
  selectedNode: number,
): number {
  const effectiveNode = getEffectiveTalentNode(
    character,
    selectedNode as TalentNodeSelection,
  );
  if (key === "normalAttack") return effectiveNode >= 6 ? 10 : 0;

  const talentNode = key === "skill1" ? 9 : key === "skill2" ? 12 : 15;
  if (effectiveNode < talentNode) return 0;
  const talentMultiplier =
    key === "skill1"
      ? character.talentMultipliers.talent9
      : key === "skill2"
        ? character.talentMultipliers.talent12
        : character.talentMultipliers.talent15;
  return talentMultiplier.status === "increase" &&
    typeof talentMultiplier.value === "number" &&
    Number.isFinite(talentMultiplier.value) &&
    talentMultiplier.value >= 0
    ? talentMultiplier.value * 100
    : 0;
}

function parseMultiplierPercent(value: string): string {
  if (value.trim() === "") return "";
  const parsed = Number(value);
  return Number.isFinite(parsed) ? String(parsed / 100) : value;
}

function createCharacterSetting(character: EngineCharacter): CharacterSetting {
  const skills = {} as Record<SkillKey, SkillSetting>;

  (Object.keys(skillLabels) as SkillKey[]).forEach((key) => {
    const defaultLevel: SkillLevel =
      character.rarity === "UR" ? "initial" : "max";
    skills[key] = {
      level: defaultLevel,
      multiplier: getDefaultMultiplier(character, key, defaultLevel),
      customMultiplier: false,
    };
  });

  return {
    talentNode: 5,
    applyTalent: true,
    nonSameTrait: false,
    treatSelfHpConditionAsMet: true,
    skill1PreCastSeconds: "",
    skill2PreCastSeconds: "",
    weaponQuality: "rainbow",
    hangingTraitDamageBonus: 15,
    autoApplyWandEffects: false,
    initialUltimateGauge: 6500,
    minimumHealingCastsEnabled: false,
    minimumHealingCasts: 2,
    skills,
  };
}

export default function StackScoreSimulator() {
  // 使用 lazy initializer 在首次 render 時讀取本機設定，避免預設值覆蓋舊設定。
  const [savedSettings] = useState<SavedStackScoreSettings | null>(
    loadSavedStackScoreSettings,
  );

  const [characters, setCharacters] = useState<EngineCharacter[]>([]);
  const [strengthBaseData, setStrengthBaseData] =
    useState<StrengthBaseDataV2 | null>(null);
  const [monsters, setMonsters] = useState<StrengthEnemySettings[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [slotFilters, setSlotFilters] = useState<CharacterFilters[]>(
    () =>
      savedSettings?.slotFilters ?? [
        { rarity: [], element: [], characterClass: [] },
        { rarity: [], element: [], characterClass: [] },
        { rarity: [], element: [], characterClass: [] },
      ],
  );
  const [slotSearch, setSlotSearch] = useState<string[]>(
    () => savedSettings?.slotSearch ?? ["", "", ""],
  );

  const [team, setTeam] = useState<(string | null)[]>(
    () => savedSettings?.team ?? [null, null, null],
  );
  const [settings, setSettings] = useState<(CharacterSetting | null)[]>(
    () => savedSettings?.settings ?? [null, null, null],
  );
  const [duration, setDuration] = useState(
    () => savedSettings?.duration ?? 50,
  );
  const [selectedEnemyIds, setSelectedEnemyIds] = useState<string[]>(
    () => savedSettings?.selectedEnemyIds ?? [],
  );
  const [enemyOpeningEffects, setEnemyOpeningEffects] = useState<
    Record<string, TeamEnemyOpeningEffect[]>
  >(() => savedSettings?.enemyOpeningEffects ?? {});
  const [bossSettings, setBossSettings] = useState<TeamBossSettings>(
    () =>
      savedSettings?.bossSettings ?? {
        element: "",
        normalAttack: { enabled: true, target: "all" },
        ultimate: { enabled: true, target: "all" },
        ultimateGaugeMaximum: 10000,
        ultimateGaugePerSecond: 5000 / 15,
        initialUltimateGauge: 5000,
      },
  );
  const [simulationResult, setSimulationResult] =
    useState<TeamSimulationResult | null>(null);
  const [isSimulating, setIsSimulating] = useState(false);
  const [simulationError, setSimulationError] = useState<string | null>(null);
  const [selectedLogIndex, setSelectedLogIndex] = useState<number | null>(null);
  const [logCharacterFilter, setLogCharacterFilter] = useState("all");
  const [logSkillFilter, setLogSkillFilter] = useState("all");
  const [logTypeFilter, setLogTypeFilter] = useState("all");
  const workerRef = useRef<Worker | null>(null);

  useEffect(() => {
    let cancelled = false;

    loadStrengthData()
      .then((data) => {
        if (!cancelled) {
          setCharacters(data.characterData.dataset.getAll());
          setStrengthBaseData(data.strengthBaseData);
          setMonsters(
            data.monsterData.map((monster) => ({
              id: monster.id,
              name: monster.name,
              kind: monster.kind,
              physicalDefenseType: monster.physicalDefenseType,
              magicDefenseType: monster.magicDefenseType,
              maxHp: monster.maxHp,
            })),
          );
        }
      })
      .catch((reason) => {
        if (!cancelled) {
          setError(
            reason instanceof Error ? reason.message : "角色資料載入失敗",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  // 所有會影響模擬輸入的設定變更時，自動保存到目前瀏覽器。
  useEffect(() => {
    try {
      const saved: SavedStackScoreSettings = {
        version: 1,
        slotFilters,
        slotSearch,
        team,
        settings,
        duration,
        selectedEnemyIds,
        enemyOpeningEffects,
        bossSettings,
      };
      window.localStorage.setItem(
        STACK_SCORE_STORAGE_KEY,
        JSON.stringify(saved),
      );
    } catch (reason) {
      // 本機儲存空間不可用或已滿時，不影響模擬器本身。
      console.warn("疊分樂模擬設定無法保存至本機：", reason);
    }
  }, [
    slotFilters,
    slotSearch,
    team,
    settings,
    duration,
    selectedEnemyIds,
    enemyOpeningEffects,
    bossSettings,
  ]);

  const selectedCharacters = team.map(
    (id) => characters.find((character) => character.id === id) ?? null,
  );

  // 每個隊伍位置都有獨立篩選；已選角色即使不符合目前篩選，也會保留在該位置選單。
  function getSlotCharacterOptions(slot: number): EngineCharacter[] {
    const filters = slotFilters[slot];
    const keyword = slotSearch[slot].trim().toLocaleLowerCase();
    const filtered = characters.filter(
      (character) =>
        (!keyword || character.name.toLocaleLowerCase().includes(keyword)) &&
        (!filters.rarity.length ||
          filters.rarity.includes(character.rarity as CharacterRarity)) &&
        (!filters.element.length ||
          filters.element.includes(character.element as CharacterElement)) &&
        (!filters.characterClass.length ||
          filters.characterClass.includes(character.class as CharacterClass)),
    );
    const selected = selectedCharacters[slot];
    if (
      selected &&
      !filtered.some((character) => character.id === selected.id)
    ) {
      filtered.unshift(selected);
    }
    return filtered;
  }

  function updateSlotFilter<K extends keyof CharacterFilters>(
    slot: number,
    key: K,
    value: CharacterFilters[K][number],
  ) {
    setSlotFilters((previous) =>
      previous.map((filters, index) =>
        index === slot
          ? ({
              ...filters,
              [key]: toggle(filters[key] as string[], value),
            } as CharacterFilters)
          : filters,
      ),
    );
  }

  function clearSlotFilters(slot: number) {
    setSlotFilters((previous) =>
      previous.map((filters, index) =>
        index === slot
          ? { rarity: [], element: [], characterClass: [] }
          : filters,
      ),
    );
    setSlotSearch((previous) =>
      previous.map((value, index) => (index === slot ? "" : value)),
    );
  }

  function setCharacter(slot: number, characterId: string) {
    const character = characters.find((item) => item.id === characterId);

    setTeam((previous) =>
      previous.map((id, index) => (index === slot ? characterId || null : id)),
    );

    setSettings((previous) =>
      previous.map((setting, index) =>
        index === slot
          ? character
            ? createCharacterSetting(character)
            : null
          : setting,
      ),
    );
  }

  function updateCharacterSetting(
    slot: number,
    patch: Partial<CharacterSetting>,
  ) {
    setSettings((previous) =>
      previous.map((setting, index) =>
        index === slot && setting ? { ...setting, ...patch } : setting,
      ),
    );
  }

  function updateSkillSetting(
    slot: number,
    key: SkillKey,
    patch: Partial<SkillSetting>,
  ) {
    setSettings((previous) =>
      previous.map((setting, index) => {
        if (index !== slot || !setting) return setting;

        return {
          ...setting,
          skills: {
            ...setting.skills,
            [key]: {
              ...setting.skills[key],
              ...patch,
            },
          },
        };
      }),
    );
  }

  function changeSkillLevel(
    slot: number,
    character: EngineCharacter,
    key: SkillKey,
    level: SkillLevel,
  ) {
    const current = settings[slot]?.skills[key];
    if (!current) return;

    // 如果倍率曾經手動修改，切換等級時保留手動倍率。
    // 使用者可以按「套用該等級預設倍率」重新載入預設值。
    updateSkillSetting(slot, key, {
      level,
      multiplier: current.customMultiplier
        ? current.multiplier
        : getDefaultMultiplier(character, key, level),
    });
  }

  function applyAllSkillLevels(
    slot: number,
    character: EngineCharacter,
    level: SkillLevel,
  ) {
    (Object.keys(skillLabels) as SkillKey[]).forEach((key) => {
      const current = settings[slot]?.skills[key];

      updateSkillSetting(slot, key, {
        level,
        multiplier: current?.customMultiplier
          ? current.multiplier
          : getDefaultMultiplier(character, key, level),
      });
    });
  }

  function addEnemyOpeningEffect(enemyId: string) {
    const effect: TeamEnemyOpeningEffect = {
      id: `${enemyId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      attribute: "physicalDefense",
      direction: "down",
      magnitude: "small",
      durationSeconds: 15,
      enabled: true,
    };
    setEnemyOpeningEffects((previous) => ({
      ...previous,
      [enemyId]: [...(previous[enemyId] ?? []), effect],
    }));
  }

  function updateEnemyOpeningEffect(
    enemyId: string,
    effectId: string,
    patch: Partial<TeamEnemyOpeningEffect>,
  ) {
    setEnemyOpeningEffects((previous) => ({
      ...previous,
      [enemyId]: (previous[enemyId] ?? []).map((effect) =>
        effect.id === effectId ? { ...effect, ...patch } : effect,
      ),
    }));
  }

  function removeEnemyOpeningEffect(enemyId: string, effectId: string) {
    setEnemyOpeningEffects((previous) => ({
      ...previous,
      [enemyId]: (previous[enemyId] ?? []).filter(
        (effect) => effect.id !== effectId,
      ),
    }));
  }

  function updateBossSettings(
    key: "normalAttack" | "ultimate",
    patch: Partial<TeamBossSettings["normalAttack"]>,
  ) {
    setBossSettings((previous) => ({
      ...previous,
      [key]: { ...previous[key], ...patch },
    }));
  }

  function runSimulation() {
    try {
      if (!strengthBaseData) {
        setSimulationError("強度基準資料尚未載入完成。");
        return;
      }
      if (selectedCharacters.some((character) => !character)) {
        setSimulationError("請先選滿三位角色。");
        return;
      }
      const selectedEnemies = selectedEnemyIds.flatMap((id) => {
        const enemy = monsters.find((item) => item.id === id);
        return enemy ? [enemy] : [];
      });
      if (selectedEnemies.length === 0) {
        setSimulationError("請至少選擇一名第三波敵人。");
        return;
      }
      if (!bossSettings.element) {
        setSimulationError("請先設定 BOSS 屬性，才能正確計算屬性克制傷害。");
        return;
      }

      const configs: Record<string, TeamCombatMemberConfig> = {};
      const members = selectedCharacters.map((character, slot) => {
        if (!character) throw new Error("隊伍角色設定不完整。");
        const setting = settings[slot];
        if (!setting) throw new Error(`位置 ${slot + 1} 尚未完成設定。`);
        const selectedNode = (
          character.rarity === "UR"
            ? setting.applyTalent
              ? setting.talentNode
              : 3
            : 6
        ) as TalentNodeSelection;
        const skillLevel = (key: SkillKey): SkillLevel =>
          character.rarity === "UR" ? setting.skills[key].level : "max";
        const skillMultiplier = (key: Exclude<SkillKey, "normalAttack">) =>
          setting.skills[key].multiplier;
        const calculated = calculateCharacterStats(
          character,
          strengthBaseData,
          setting.weaponQuality,
          selectedNode,
          "same",
          "UR",
          "rainbow",
          setting.hangingTraitDamageBonus === "jingyan"
            ? 0
            : setting.hangingTraitDamageBonus,
          setting.autoApplyWandEffects,
          setting.hangingTraitDamageBonus === "jingyan",
        );
        const combatStats = {
          ...calculated.stats,
          attributeBoost: calculated.additionalStats.attributeBoost ?? null,
          attributeResistance:
            calculated.additionalStats.attributeResistance ?? null,
          abnormalResistance:
            calculated.additionalStats.abnormalResistance ?? null,
          criticalDamageResistance:
            calculated.additionalStats.criticalDamageResistance ?? null,
          criticalResistance:
            calculated.additionalStats.criticalResistance ?? null,
        } as CharacterCombatStats;
        const config: TeamCombatMemberConfig = {
          character,
          normalAttackLevel: skillLevel("normalAttack"),
          skill1Level: skillLevel("skill1"),
          skill2Level: skillLevel("skill2"),
          ultimateLevel: skillLevel("ultimate"),
          // 未手動修改時不傳倍率覆寫，直接使用角色原始技能資料；
          // 讓共用傷害計算器依 selectedNode 自動加上天賦 6／9／12／15 的倍率。
          // 只有使用者明確修改倍率時，才以輸入值覆寫原始倍率，天賦加成仍由
          // calculateCharacterSkillDamage／calculateCharacterNormalAttackDamage 套用。
          normalAttackCoefficientOverride: setting.skills.normalAttack
            .customMultiplier
            ? setting.skills.normalAttack.multiplier
            : undefined,
          skillCoefficientOverrides: {
            skill1: setting.skills.skill1.customMultiplier
              ? skillMultiplier("skill1")
              : undefined,
            skill2: setting.skills.skill2.customMultiplier
              ? skillMultiplier("skill2")
              : undefined,
            ultimate: setting.skills.ultimate.customMultiplier
              ? skillMultiplier("ultimate")
              : undefined,
          },
          selectedNode,
          stats: combatStats,
          elementRelation: "neutral",
          mode: "maximum",
          environment: DEFAULT_ENVIRONMENT,
          weaponDamageBonus:
            setting.nonSameTrait && setting.weaponQuality === "rainbow"
              ? Math.max(0, (calculated.weaponDamageBonus ?? 0) - 0.07)
              : calculated.weaponDamageBonus,
          hangingTraitDamageBonus: calculated.hangingTraitDamageBonus,
          hangingTraitHealingBonus: calculated.hangingTraitHealingBonus,
          breakthroughTraitDamageBonus: calculateBreakthroughTraitDamageBonus(
            character.maxBreakthroughTrait,
            character.element ?? "",
            character.attackType ?? "",
          ),
          breakthroughTraitHealingBonus: calculateBreakthroughTraitHealingBonus(
            character.maxBreakthroughTrait,
          ),
          treatSelfHpConditionAsMet: setting.treatSelfHpConditionAsMet,
        };
        configs[character.id] = config;
        // UI 輸入的是第三波倒數時間；轉成「第三波開始前已經過的秒數」交給模擬器。
        // 例如模擬長度 50 秒，輸入 55 代表開始前 5 秒施放，輸入 50 代表開始瞬間施放。
        // 保留輸入框的原始字串，避免輸入 55 時第一個字元 5 就被強制改成 50。
        // 真正建立模擬輸入時才換算成「第三波開始前已經過的秒數」。
        const toPreCastElapsed = (value: string): number | null => {
          if (value.trim() === "") return null;
          const countdownSeconds = Number(value);
          if (!Number.isFinite(countdownSeconds) || countdownSeconds < duration)
            return null;
          return Math.round(countdownSeconds) - duration;
        };
        const skill1PreCastElapsed = toPreCastElapsed(
          setting.skill1PreCastSeconds,
        );
        const skill2PreCastElapsed = toPreCastElapsed(
          setting.skill2PreCastSeconds,
        );
        const scheduleInput = createTeamMemberScheduleInput(
          config,
          setting.initialUltimateGauge,
          {
            skill1PreCastSeconds: skill1PreCastElapsed,
            skill2PreCastSeconds: skill2PreCastElapsed,
          },
        );
        // 京彥[楓紅槍刃]的滿突破特性為必殺槽上升 9%，
        // 作為掛件時套用到該位置角色的必殺值獲取倍率，不加入隊伍。
        if (setting.hangingTraitDamageBonus === "jingyan") {
          scheduleInput.ultimateGaugeMultiplier =
            (scheduleInput.ultimateGaugeMultiplier ?? 1) *
            getBreakthroughUltimateGaugeMultiplier("必殺槽上升9%");
        }
        return scheduleInput;
      });

      const input: TeamSimulationInput = {
        members,
        configs,
        enemies: selectedEnemies,
        durationSeconds: duration,
        boss: {
          ...bossSettings,
          normalAttack: {
            ...bossSettings.normalAttack,
            intervalSeconds: 335 / 68,
            gaugeGain: 500,
          },
          ultimate: { ...bossSettings.ultimate, gaugeGain: 500 },
          ultimateGaugeMaximum: 10000,
          initialUltimateGauge: 5000,
          ultimateGaugePerSecond: 5000 / 15,
        },
        supportRequirements: selectedCharacters.flatMap((character, slot) => {
          const setting = settings[slot];
          if (!character || !setting) return [];
          return [
            {
              characterId: character.id,
              minimumHealingCastsEnabled: setting.minimumHealingCastsEnabled,
              minimumHealingCasts: setting.minimumHealingCasts,
            },
          ];
        }),
        enemyOpeningEffects: selectedEnemies.map((enemy) => ({
          enemyId: enemy.id,
          effects: enemyOpeningEffects[enemy.id] ?? [],
        })),
      };

      workerRef.current?.terminate();
      setSimulationResult(null);
      setSimulationError(null);
      setSelectedLogIndex(null);
      setIsSimulating(true);
      const worker = new Worker(
        new URL("./teamSimulation.worker.ts", import.meta.url),
        { type: "module" },
      );
      workerRef.current = worker;
      worker.onmessage = (
        event: MessageEvent<
          | { type: "result"; result: TeamSimulationResult }
          | { type: "error"; message: string }
        >,
      ) => {
        worker.terminate();
        workerRef.current = null;
        setIsSimulating(false);
        if (event.data.type === "result") {
          setSimulationResult(event.data.result);
        } else {
          setSimulationError(event.data.message);
        }
      };
      worker.onerror = () => {
        worker.terminate();
        workerRef.current = null;
        setIsSimulating(false);
        setSimulationError("模擬執行失敗，請確認設定後再試一次。");
      };
      worker.postMessage({ input });
    } catch (reason) {
      setIsSimulating(false);
      setSimulationError(
        reason instanceof Error ? reason.message : "無法建立模擬資料。",
      );
    }
  }

  function stopSimulation() {
    workerRef.current?.terminate();
    workerRef.current = null;
    setIsSimulating(false);
  }

  if (loading) {
    return (
      <main className="stack-sim-page">
        <p>正在載入角色資料…</p>
      </main>
    );
  }

  if (error) {
    return (
      <main className="stack-sim-page">
        <p className="stack-sim-error">{error}</p>
      </main>
    );
  }

  return (
    <main className="strength-v2-page stack-sim-page">
      <header className="stack-sim-header">
        <div>
          <h2>疊分樂模擬</h2>
          <p>
            三位角色共用同一場戰鬥，採用與強度計算器 B
            模式相同的貪婪式單步選擇。
          </p>
        </div>
        <span className="stack-sim-team-count">
          {team.filter(Boolean).length} / 3 人
        </span>
      </header>

      <section className="strength-v2-section stack-sim-section">
        <h2>隊伍角色與個別設定</h2>
        <p className="strength-v2-muted">
          每個位置可獨立搜尋與篩選角色；調整其他位置的條件不會影響已選角色或其他位置。
        </p>

        <div className="stack-sim-team-grid">
          {selectedCharacters.map((character, slot) => {
            const setting = settings[slot];

            return (
              <article className="stack-sim-slot" key={slot}>
                <div className="stack-sim-slot-title">位置 {slot + 1}</div>
                <input
                  className="stack-sim-search"
                  value={slotSearch[slot]}
                  onChange={(event) =>
                    setSlotSearch((previous) =>
                      previous.map((value, index) =>
                        index === slot ? event.target.value : value,
                      ),
                    )
                  }
                  placeholder={`搜尋位置 ${slot + 1} 的角色…`}
                />
                <div className="stack-sim-slot-filters">
                  <div>
                    <span>稀有度</span>
                    {rarityOptions.map((value) => (
                      <button
                        type="button"
                        key={value}
                        className={
                          slotFilters[slot].rarity.includes(value)
                            ? "is-active"
                            : ""
                        }
                        onClick={() => updateSlotFilter(slot, "rarity", value)}
                      >
                        {value}
                      </button>
                    ))}
                  </div>
                  <div>
                    <span>屬性</span>
                    {elementOptions.map((value) => (
                      <button
                        type="button"
                        key={value}
                        className={
                          slotFilters[slot].element.includes(value)
                            ? "is-active"
                            : ""
                        }
                        onClick={() => updateSlotFilter(slot, "element", value)}
                      >
                        {value}
                      </button>
                    ))}
                  </div>
                  <div>
                    <span>職業</span>
                    {classOptions.map((value) => (
                      <button
                        type="button"
                        key={value}
                        className={
                          slotFilters[slot].characterClass.includes(value)
                            ? "is-active"
                            : ""
                        }
                        onClick={() =>
                          updateSlotFilter(slot, "characterClass", value)
                        }
                      >
                        {value}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="stack-sim-slot-filter-footer">
                  <span>
                    符合條件：{getSlotCharacterOptions(slot).length} 位
                  </span>
                  <button type="button" onClick={() => clearSlotFilters(slot)}>
                    清除本位置篩選
                  </button>
                </div>

                <select
                  value={team[slot] ?? ""}
                  onChange={(event) => setCharacter(slot, event.target.value)}
                >
                  <option value="">選擇角色</option>
                  {getSlotCharacterOptions(slot).map((item) => (
                    <option
                      key={item.id}
                      value={item.id}
                      disabled={team.some(
                        (id, index) => index !== slot && id === item.id,
                      )}
                    >
                      {item.name}（{item.rarity}・{item.element}・{item.class}）
                    </option>
                  ))}
                </select>

                {!character || !setting ? (
                  <div className="stack-sim-empty">尚未選擇角色</div>
                ) : (
                  <div className="stack-sim-character-settings">
                    <div className="stack-sim-character-meta">
                      {character.rarity}　{character.element}屬性　
                      {character.class}　
                      {character.attackType === "physical"
                        ? "　物理攻擊"
                        : character.attackType === "magic"
                          ? "　魔法攻擊"
                          : "　攻擊類型未標示"}
                    </div>

                    <div className="stack-sim-setting-grid">
                      <label>
                        天賦解鎖節點
                        <select
                          value={setting.talentNode}
                          disabled={
                            !setting.applyTalent || character.rarity !== "UR"
                          }
                          onChange={(event) =>
                            updateCharacterSetting(slot, {
                              talentNode: Number(event.target.value),
                            })
                          }
                        >
                          <option value={3}>不額外解鎖</option>
                          {Array.from(
                            { length: 14 },
                            (_, index) => index + 4,
                          ).map((node) => (
                            <option key={node} value={node}>
                              天賦 {node}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label>
                        武器品質
                        <select
                          value={setting.weaponQuality}
                          onChange={(event) =>
                            updateCharacterSetting(slot, {
                              weaponQuality: event.target
                                .value as WeaponQuality,
                            })
                          }
                        >
                          <option value="gold">金武</option>
                          <option value="rainbow">彩武</option>
                        </select>
                      </label>

                      <label>
                        掛件傷害特性
                        <select
                          value={setting.hangingTraitDamageBonus}
                          onChange={(event) =>
                            updateCharacterSetting(slot, {
                              hangingTraitDamageBonus:
                                event.target.value === "jingyan"
                                  ? "jingyan"
                                  : (Number(
                                      event.target.value,
                                    ) as HangingTraitDamageBonus),
                            })
                          }
                        >
                          {[15, 10, 8, 5].map((value) => (
                            <option key={value} value={value}>
                              {value}%
                            </option>
                          ))}
                          <option value="jingyan">京彥</option>
                        </select>
                      </label>
                    </div>

                    <label className="stack-sim-checkbox">
                      <input
                        type="checkbox"
                        checked={setting.applyTalent}
                        disabled={character.rarity !== "UR"}
                        onChange={(event) =>
                          updateCharacterSetting(slot, {
                            applyTalent: event.target.checked,
                          })
                        }
                      />
                      套用角色天賦效果
                    </label>
                    <label className="stack-sim-checkbox">
                      <input
                        type="checkbox"
                        checked={setting.nonSameTrait}
                        onChange={(event) =>
                          updateCharacterSetting(slot, {
                            nonSameTrait: event.target.checked,
                          })
                        }
                      />
                      是否非同特性（彩武不計入屬性 7% 加成）
                    </label>
                    <label className="stack-sim-checkbox">
                      <input
                        type="checkbox"
                        checked={setting.autoApplyWandEffects}
                        onChange={(event) =>
                          updateCharacterSetting(slot, {
                            autoApplyWandEffects: event.target.checked,
                          })
                        }
                      />
                      杖角色自動套用杖掛件效果
                    </label>
                    <div className="stack-sim-setting-grid stack-sim-extra-settings">
                      <label>
                        開場必殺值（%）
                        <input
                          type="number"
                          min="0"
                          max="100"
                          step="1"
                          value={setting.initialUltimateGauge / 100}
                          onChange={(event) =>
                            updateCharacterSetting(slot, {
                              initialUltimateGauge: Math.max(
                                0,
                                Math.min(
                                  10000,
                                  (Number(event.target.value) || 0) * 100,
                                ),
                              ),
                            })
                          }
                        />
                      </label>
                    </div>
                    <label className="stack-sim-checkbox">
                      <input
                        type="checkbox"
                        checked={setting.minimumHealingCastsEnabled}
                        onChange={(event) =>
                          updateCharacterSetting(slot, {
                            minimumHealingCastsEnabled: event.target.checked,
                          })
                        }
                      />
                      啟用回血技能最低施放次數
                    </label>
                    {setting.minimumHealingCastsEnabled ? (
                      <label className="stack-sim-healing-minimum-count">
                        <span>最低施放次數</span>
                        <input
                          type="number"
                          min="1"
                          max="20"
                          step="1"
                          value={setting.minimumHealingCasts}
                          onChange={(event) =>
                            updateCharacterSetting(slot, {
                              minimumHealingCasts: Math.max(
                                1,
                                Math.min(20, Number(event.target.value) || 1),
                              ),
                            })
                          }
                        />
                        <span>次</span>
                      </label>
                    ) : null}
                    <p className="stack-sim-muted stack-sim-healing-note">
                      僅分類為「回血」之技能，不含必殺技。
                    </p>

                    <label className="stack-sim-checkbox">
                      <input
                        type="checkbox"
                        checked={setting.treatSelfHpConditionAsMet}
                        onChange={(event) =>
                          updateCharacterSetting(slot, {
                            treatSelfHpConditionAsMet: event.target.checked,
                          })
                        }
                      />
                      將自身生命值條件視為成立
                    </label>

                    <div className="stack-sim-setting-grid stack-sim-extra-settings">
                      <label>
                        一技能：施放時的倒數秒數
                        <input
                          type="number"
                          min={duration}
                          step="1"
                          placeholder={`至少 ${duration} 秒`}
                          value={setting.skill1PreCastSeconds}
                          onChange={(event) =>
                            updateCharacterSetting(slot, {
                              skill1PreCastSeconds: event.target.value,
                            })
                          }
                        />
                      </label>
                      <label>
                        二技能：施放時的倒數秒數
                        <input
                          type="number"
                          min={duration}
                          step="1"
                          placeholder={`至少 ${duration} 秒`}
                          value={setting.skill2PreCastSeconds}
                          onChange={(event) =>
                            updateCharacterSetting(slot, {
                              skill2PreCastSeconds: event.target.value,
                            })
                          }
                        />
                      </label>
                    </div>
                    <p className="stack-sim-muted stack-sim-healing-note">
                      角色剋屬時，已施放技能將額外增加 5% 必殺值。
                    </p>

                    <div className="stack-sim-skill-heading">
                      <strong>技能設定</strong>
                      <div>
                        <button
                          type="button"
                          disabled={character.rarity !== "UR"}
                          onClick={() =>
                            applyAllSkillLevels(slot, character, "initial")
                          }
                        >
                          全部初始等級
                        </button>
                        <button
                          type="button"
                          disabled={character.rarity !== "UR"}
                          onClick={() =>
                            applyAllSkillLevels(slot, character, "max")
                          }
                        >
                          全部滿級
                        </button>
                      </div>
                    </div>

                    <div className="stack-sim-skill-list">
                      {(Object.keys(skillLabels) as SkillKey[]).map((key) => {
                        const skillSetting = setting.skills[key];
                        const selectedTalentNode =
                          character.rarity === "UR"
                            ? setting.applyTalent
                              ? setting.talentNode
                              : 3
                            : 6;
                        const talentCoefficientBonus =
                          getSkillTalentCoefficientBonus(
                            character,
                            key,
                            selectedTalentNode,
                          );

                        return (
                          <div className="stack-sim-skill-row" key={key}>
                            <div className="stack-sim-skill-name">
                              <strong>
                                {skillLabels[key]}｜
                                {key === "normalAttack"
                                  ? "普通攻擊"
                                  : character[key].type}
                              </strong>
                              <small>
                                {key === "normalAttack"
                                  ? "無"
                                  : (() => {
                                      const description =
                                        getSkillEffectsWithTalent(
                                          character,
                                          key,
                                          character.rarity === "UR"
                                            ? skillSetting.level
                                            : "max",
                                          selectedTalentNode as TalentNodeSelection,
                                        ).effectText.trim();
                                      return !description || description === "0"
                                        ? "無"
                                        : description;
                                    })()}
                              </small>
                              {talentCoefficientBonus > 0 && (
                                <small className="stack-sim-talent-coefficient">
                                  天賦倍率 +
                                  {Number(talentCoefficientBonus.toFixed(2))}
                                  %（計算時自動套用）
                                </small>
                              )}
                            </div>

                            <label>
                              等級
                              <select
                                value={skillSetting.level}
                                disabled={character.rarity !== "UR"}
                                onChange={(event) =>
                                  changeSkillLevel(
                                    slot,
                                    character,
                                    key,
                                    event.target.value as SkillLevel,
                                  )
                                }
                              >
                                <option value="initial">初始</option>
                                <option value="max">滿級</option>
                              </select>
                            </label>

                            <label>
                              倍率／係數
                              <input
                                type="number"
                                min="0"
                                step="1"
                                value={formatMultiplierPercent(
                                  skillSetting.multiplier,
                                )}
                                onChange={(event) =>
                                  updateSkillSetting(slot, key, {
                                    multiplier: parseMultiplierPercent(
                                      event.target.value,
                                    ),
                                    customMultiplier: true,
                                  })
                                }
                              />
                            </label>

                            <button
                              type="button"
                              className="stack-sim-reset-multiplier"
                              onClick={() =>
                                updateSkillSetting(slot, key, {
                                  multiplier: getDefaultMultiplier(
                                    character,
                                    key,
                                    skillSetting.level,
                                  ),
                                  customMultiplier: false,
                                })
                              }
                            >
                              套用該等級預設倍率
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </section>

      <section className="strength-v2-section stack-sim-section">
        <h2>第三波敵人設定</h2>
        <p className="strength-v2-muted">
          依照清單順序作為敵人出場順序；前一名敵人被擊倒後，自動切換至下一名。
        </p>
        <div className="stack-sim-enemy-add">
          <label>
            新增敵人
            <select
              value=""
              onChange={(event) => {
                const id = event.target.value;
                if (id && !selectedEnemyIds.includes(id))
                  setSelectedEnemyIds((previous) => [...previous, id]);
              }}
            >
              <option value="">選擇要加入的敵人</option>
              {monsters
                .filter((enemy) => !selectedEnemyIds.includes(enemy.id))
                .map((enemy) => (
                  <option key={enemy.id} value={enemy.id}>
                    {enemy.name}
                  </option>
                ))}
            </select>
          </label>
        </div>
        <div className="stack-sim-enemy-list">
          {selectedEnemyIds.map((id, index) => {
            const enemy = monsters.find((item) => item.id === id);
            if (!enemy) return null;
            return (
              <div className="stack-sim-enemy-option" key={enemy.id}>
                <strong>
                  {index + 1}. {enemy.name}
                </strong>
                <small>
                  {enemy.maxHp === null
                    ? "無限生命"
                    : `HP ${enemy.maxHp.toLocaleString()}`}
                  ・物防{enemy.physicalDefenseType}／魔防
                  {enemy.magicDefenseType}
                </small>
                <div className="stack-sim-enemy-actions">
                  <button
                    type="button"
                    disabled={index === 0}
                    onClick={() =>
                      setSelectedEnemyIds((previous) => {
                        const next = [...previous];
                        [next[index - 1], next[index]] = [
                          next[index],
                          next[index - 1],
                        ];
                        return next;
                      })
                    }
                  >
                    上移
                  </button>
                  <button
                    type="button"
                    disabled={index === selectedEnemyIds.length - 1}
                    onClick={() =>
                      setSelectedEnemyIds((previous) => {
                        const next = [...previous];
                        [next[index + 1], next[index]] = [
                          next[index],
                          next[index + 1],
                        ];
                        return next;
                      })
                    }
                  >
                    下移
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedEnemyIds((previous) =>
                        previous.filter((item) => item !== id),
                      )
                    }
                  >
                    移除
                  </button>
                </div>
              </div>
            );
          })}
          {selectedEnemyIds.length === 0 && (
            <p className="stack-sim-muted">尚未加入敵人。</p>
          )}
        </div>
        {monsters
          .filter((enemy) => selectedEnemyIds.includes(enemy.id))
          .map((enemy) => (
            <div
              className="stack-sim-opening-editor"
              key={`opening-${enemy.id}`}
            >
              <div className="stack-sim-opening-heading">
                <strong>{enemy.name}｜開場效果</strong>
                <button
                  type="button"
                  onClick={() => addEnemyOpeningEffect(enemy.id)}
                >
                  ＋新增效果
                </button>
              </div>
              {(enemyOpeningEffects[enemy.id] ?? []).length === 0 ? (
                <p className="stack-sim-muted">尚未設定開場效果。</p>
              ) : (
                (enemyOpeningEffects[enemy.id] ?? []).map((effect) => (
                  <div className="stack-sim-opening-row" key={effect.id}>
                    <label>
                      屬性
                      <select
                        value={effect.attribute}
                        onChange={(event) =>
                          updateEnemyOpeningEffect(enemy.id, effect.id, {
                            attribute: event.target
                              .value as TeamEnemyOpeningEffect["attribute"],
                          })
                        }
                      >
                        <option value="physicalAttack">物理攻擊</option>
                        <option value="magicAttack">魔法攻擊</option>
                        <option value="physicalDefense">物理防禦</option>
                        <option value="magicDefense">魔法防禦</option>
                        <option value="speed">速度</option>
                      </select>
                    </label>
                    <label>
                      方向
                      <select
                        value={effect.direction}
                        onChange={(event) =>
                          updateEnemyOpeningEffect(enemy.id, effect.id, {
                            direction: event.target
                              .value as TeamEnemyOpeningEffect["direction"],
                          })
                        }
                      >
                        <option value="up">提升</option>
                        <option value="down">降低</option>
                      </select>
                    </label>
                    <label>
                      幅度
                      <select
                        value={effect.magnitude}
                        onChange={(event) =>
                          updateEnemyOpeningEffect(enemy.id, effect.id, {
                            magnitude: event.target
                              .value as TeamEnemyOpeningEffect["magnitude"],
                          })
                        }
                      >
                        <option value="small">小幅</option>
                        <option value="medium">中幅</option>
                        <option value="large">大幅</option>
                      </select>
                    </label>
                    <label>
                      持續秒數
                      <input
                        type="number"
                        min="0.1"
                        step="0.5"
                        value={effect.durationSeconds}
                        onChange={(event) =>
                          updateEnemyOpeningEffect(enemy.id, effect.id, {
                            durationSeconds: Math.max(
                              0.1,
                              Number(event.target.value) || 0.1,
                            ),
                          })
                        }
                      />
                    </label>
                    <label className="stack-sim-opening-enabled">
                      <input
                        type="checkbox"
                        checked={effect.enabled}
                        onChange={(event) =>
                          updateEnemyOpeningEffect(enemy.id, effect.id, {
                            enabled: event.target.checked,
                          })
                        }
                      />
                      啟用
                    </label>
                    <button
                      type="button"
                      className="stack-sim-opening-remove"
                      onClick={() =>
                        removeEnemyOpeningEffect(enemy.id, effect.id)
                      }
                    >
                      刪除
                    </button>
                  </div>
                ))
              )}
            </div>
          ))}
      </section>

      <section className="strength-v2-section stack-sim-section">
        <h2>BOSS 行動設定</h2>
        <p className="strength-v2-muted">
          BOSS 速度固定為 68；開場必殺值固定 50%，每秒恢復約
          333.33，約第三次行動時施放必殺技。所有受擊角色固定增加 500
          必殺值，會套用角色自身的必殺槽上升特性。
        </p>
        <div className="stack-sim-boss-settings">
          <div className="stack-sim-boss-element-setting">
            <label htmlFor="stack-sim-boss-element">BOSS 屬性</label>
            <select
              id="stack-sim-boss-element"
              value={bossSettings.element ?? ""}
              onChange={(event) =>
                setBossSettings((previous) => ({
                  ...previous,
                  element: event.target.value,
                }))
              }
            >
              <option value="">未設定（不套用屬性克制）</option>
              {elementOptions.map((element) => (
                <option key={element} value={element}>
                  {element}
                </option>
              ))}
            </select>
          </div>
          <div className="stack-sim-boss-setting-group">
            <div className="stack-sim-boss-group-heading">
              <strong>普通攻擊</strong>
              <label className="stack-sim-checkbox">
                <input
                  type="checkbox"
                  checked={bossSettings.normalAttack.enabled}
                  onChange={(event) =>
                    updateBossSettings("normalAttack", {
                      enabled: event.target.checked,
                    })
                  }
                />
                啟用
              </label>
            </div>
            <label>
              攻擊目標
              <select
                value={String(bossSettings.normalAttack.target)}
                onChange={(event) =>
                  updateBossSettings("normalAttack", {
                    target:
                      event.target.value === "all"
                        ? "all"
                        : event.target.value === "random"
                          ? "random"
                          : (Number(event.target.value) as 1 | 2 | 3),
                  })
                }
              >
                <option value="all">全體</option>
                <option value="random">隨機單體</option>
                <option value="1">位置 1</option>
                <option value="2">位置 2</option>
                <option value="3">位置 3</option>
              </select>
            </label>
          </div>
          <div className="stack-sim-boss-setting-group">
            <div className="stack-sim-boss-group-heading">
              <strong>BOSS 必殺技</strong>
              <label className="stack-sim-checkbox">
                <input
                  type="checkbox"
                  checked={bossSettings.ultimate.enabled}
                  onChange={(event) =>
                    updateBossSettings("ultimate", {
                      enabled: event.target.checked,
                    })
                  }
                />
                啟用
              </label>
            </div>
            <label>
              攻擊目標
              <select
                value={String(bossSettings.ultimate.target)}
                onChange={(event) =>
                  updateBossSettings("ultimate", {
                    target:
                      event.target.value === "all"
                        ? "all"
                        : event.target.value === "random"
                          ? "random"
                          : (Number(event.target.value) as 1 | 2 | 3),
                  })
                }
              >
                <option value="all">全體</option>
                <option value="random">隨機單體</option>
                <option value="1">位置 1</option>
                <option value="2">位置 2</option>
                <option value="3">位置 3</option>
              </select>
            </label>
          </div>
        </div>
      </section>

      <section className="strength-v2-section stack-sim-section">
        <h2>模擬基本設定</h2>
        <label className="stack-sim-duration">
          第三波模擬時間（秒）
          <input
            type="number"
            min="1"
            max="600"
            value={duration}
            onChange={(event) =>
              setDuration(
                Math.max(1, Math.min(600, Number(event.target.value) || 1)),
              )
            }
          />
        </label>
        <div className="stack-sim-run-actions">
          <button
            type="button"
            className="stack-sim-run-button"
            disabled={
              isSimulating ||
              team.some((id) => !id) ||
              selectedEnemyIds.length === 0
            }
            onClick={runSimulation}
          >
            {isSimulating ? "模擬計算中…" : "開始計算"}
          </button>
          {isSimulating && (
            <button
              type="button"
              className="stack-sim-stop-button"
              onClick={stopSimulation}
            >
              停止計算
            </button>
          )}
        </div>
        {simulationError && (
          <p className="stack-sim-error">{simulationError}</p>
        )}
      </section>

      {simulationResult && (
        <section className="strength-v2-section stack-sim-section stack-sim-results">
          <h2>模擬結果</h2>
          <p className="stack-sim-optimization-note">
            採用 B
            模式多路線搜尋，會同時考慮整場傷害、技能效果的後續覆蓋，以及已啟用的回血最低施放次數條件。
          </p>
          <div className="stack-sim-result-summary">
            <div>
              <span>模擬分數</span>
              <strong>
                {Math.round(simulationResult.finalScore).toLocaleString()}
              </strong>
            </div>
            <div>
              <span>第三波有效傷害</span>
              <strong>
                {Math.round(simulationResult.totalDamage).toLocaleString()}
              </strong>
            </div>
            <div>
              <span>剩餘時間</span>
              <strong>{simulationResult.remainingSeconds.toFixed(2)} 秒</strong>
            </div>
            <div>
              <span>分數倍率</span>
              <strong>×{simulationResult.scoreMultiplier}</strong>
            </div>
          </div>
          <h3>角色傷害統計</h3>
          <div className="stack-sim-result-table stack-sim-character-damage-table">
            {simulationResult.characterDamage.map((item) => {
              const share =
                simulationResult.totalDamage > 0
                  ? (item.damage / simulationResult.totalDamage) * 100
                  : 0;
              return (
                <div
                  className="stack-sim-character-damage-row"
                  key={item.characterId}
                >
                  <strong>
                    位置 {item.slot + 1}｜{item.characterName}
                  </strong>
                  <span>{Math.round(item.damage).toLocaleString()} 傷害</span>
                  <span>{item.casts} 次行動</span>
                  <span>傷害占比 {share.toFixed(1)}%</span>
                  <div className="stack-sim-share-track">
                    <div
                      style={{ width: `${Math.max(0, Math.min(100, share))}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
          <h3>技能施放次數</h3>
          <div className="stack-sim-result-table">
            {selectedCharacters.map((character, slot) =>
              character ? (
                <div key={character.id}>
                  <strong>
                    位置 {slot + 1}｜{character.name}
                  </strong>
                  <span>
                    普攻{" "}
                    {simulationResult.skillCastCounts[character.id]
                      ?.normalAttack ?? 0}
                  </span>
                  <span>
                    一技{" "}
                    {simulationResult.skillCastCounts[character.id]?.skill1 ??
                      0}
                  </span>
                  <span>
                    二技{" "}
                    {simulationResult.skillCastCounts[character.id]?.skill2 ??
                      0}
                  </span>
                  <span>
                    必殺{" "}
                    {simulationResult.skillCastCounts[character.id]?.ultimate ??
                      0}
                  </span>
                </div>
              ) : null,
            )}
          </div>
          <h3>技能傷害拆解</h3>
          <div className="stack-sim-skill-damage-list">
            {selectedCharacters.map((character, slot) =>
              character ? (
                <div
                  className="stack-sim-skill-damage-character"
                  key={character.id}
                >
                  <strong>
                    位置 {slot + 1}｜{character.name}
                  </strong>
                  <div className="stack-sim-skill-damage-grid">
                    {(Object.keys(skillLabels) as SkillKey[]).map(
                      (skillKey) => {
                        const damage = getLoggedSkillDamage(
                          simulationResult,
                          character.id,
                          skillKey,
                        );
                        const casts =
                          simulationResult.skillCastCounts[character.id]?.[
                            skillKey
                          ] ?? 0;
                        const share =
                          simulationResult.totalDamage > 0
                            ? (damage / simulationResult.totalDamage) * 100
                            : 0;
                        return (
                          <div key={skillKey}>
                            <span>{getSkillLabel(skillKey)}</span>
                            <strong>
                              {Math.round(damage).toLocaleString()}
                            </strong>
                            <small>
                              {casts} 次｜占總傷害 {share.toFixed(1)}%
                            </small>
                          </div>
                        );
                      },
                    )}
                  </div>
                </div>
              ) : null,
            )}
          </div>
          <h3>回血技能最低施放情況</h3>
          <div className="stack-sim-result-table">
            {selectedCharacters.map((character, slot) => {
              if (!character || !settings[slot]?.minimumHealingCastsEnabled)
                return null;
              const actual =
                simulationResult.supportCastCounts[character.id]?.healing ?? 0;
              const required = settings[slot]?.minimumHealingCasts ?? 2;
              return (
                <div key={character.id}>
                  <strong>
                    位置 {slot + 1}｜{character.name}
                  </strong>
                  <span>
                    回血技能 {actual} / {required} 次
                  </span>
                </div>
              );
            })}
          </div>
          <h3>效果時間軸</h3>
          {simulationResult.effectTimeline.length === 0 ? (
            <p className="stack-sim-muted">
              本次模擬沒有記錄到持續中的增益或減益效果。
            </p>
          ) : (
            (() => {
              const sortedEffects = [...simulationResult.effectTimeline].sort(
                (a, b) =>
                  a.startedAt - b.startedAt ||
                  (a.expiresAt ?? Number.POSITIVE_INFINITY) -
                    (b.expiresAt ?? Number.POSITIVE_INFINITY),
              );
              const groups = [
                {
                  title: "我方增益",
                  items: sortedEffects.filter(
                    (effect) =>
                      effect.targetSide !== "enemy" &&
                      effect.action === "increase",
                  ),
                },
                {
                  title: "我方減益／其他效果",
                  items: sortedEffects.filter(
                    (effect) =>
                      effect.targetSide !== "enemy" &&
                      effect.action !== "increase",
                  ),
                },
                {
                  title: "敵方效果（含敵人開場效果）",
                  items: sortedEffects.filter(
                    (effect) => effect.targetSide === "enemy",
                  ),
                },
              ];
              return (
                <div className="stack-sim-effect-groups">
                  {groups.map((group) => (
                    <div key={group.title} className="stack-sim-effect-group">
                      <h4>
                        {group.title}（{group.items.length}）
                      </h4>
                      {group.items.length === 0 ? (
                        <p className="stack-sim-muted">沒有紀錄</p>
                      ) : (
                        <div className="stack-sim-effect-timeline">
                          {group.items.map((effect, index) => {
                            const navigationCharacterId =
                              effect.endedByCharacterId ??
                              effect.sourceCharacterId;
                            const navigationSkillKey =
                              effect.endedBySkillKey ?? effect.sourceSkillKey;
                            const navigationTime =
                              effect.endedAt ?? effect.startedAt;
                            const sourceActionIndex =
                              simulationResult.battleLog.findIndex(
                                (entry) =>
                                  entry.type === "character" &&
                                  entry.characterId === navigationCharacterId &&
                                  entry.skillKey === navigationSkillKey &&
                                  Math.abs(entry.time - navigationTime) <= 1e-8,
                              );
                            const matchingIndex =
                              sourceActionIndex >= 0
                                ? sourceActionIndex
                                : simulationResult.battleLog.findIndex(
                                    (entry) =>
                                      entry.time + 1e-8 >= effect.startedAt,
                                  );
                            return (
                              <button
                                type="button"
                                key={`${effect.effectId}-${effect.startedAt}-${index}`}
                                className="stack-sim-effect-timeline-item"
                                onClick={() =>
                                  setSelectedLogIndex(
                                    matchingIndex >= 0 ? matchingIndex : null,
                                  )
                                }
                                title="點擊跳至此效果的施放或中斷紀錄"
                              >
                                <strong>{effect.name}</strong>
                                <span>
                                  {effect.action === "increase"
                                    ? "增益"
                                    : effect.action === "decrease"
                                      ? "減益"
                                      : effect.action === "heal"
                                        ? "治療"
                                        : effect.action === "clear"
                                          ? "清除"
                                          : "其他"}
                                  ｜{effect.attribute || effect.category}｜
                                  {effect.magnitude} {effect.value}
                                </span>
                                <span>
                                  實際生效：倒數{" "}
                                  {Math.max(
                                    0,
                                    duration - effect.startedAt,
                                  ).toFixed(2)}
                                  s ～ 倒數{" "}
                                  {Math.max(
                                    0,
                                    duration -
                                      (effect.endedAt ??
                                        effect.expiresAt ??
                                        duration),
                                  ).toFixed(2)}
                                  s
                                </span>
                                <small>
                                  效果狀態：
                                  {effect.endReason === "overwritten"
                                    ? "效果中斷｜被新效果刷新／覆蓋"
                                    : effect.endReason === "cleansed"
                                      ? "效果中斷｜被清除"
                                      : effect.endReason === "expired"
                                        ? "自然到期"
                                        : "戰鬥結束時仍有效"}
                                  {effect.endedByCharacterName
                                    ? `｜觸發者：${effect.endedByCharacterName}／${skillLabels[effect.endedBySkillKey ?? "normalAttack"]}`
                                    : ""}
                                  {effect.endReason === "overwritten" ||
                                  effect.endReason === "cleansed"
                                    ? `｜原定到期倒數 ${effect.expiresAt === null ? "未設定" : Math.max(0, duration - effect.expiresAt).toFixed(2) + "s"}`
                                    : ""}
                                </small>
                                <small>
                                  對象：
                                  {effect.targetSide === "enemy"
                                    ? effect.targetEnemyId
                                      ? `敵方｜${monsters.find((enemy) => enemy.id === effect.targetEnemyId)?.name ?? effect.targetEnemyId}`
                                      : effect.range === "all"
                                        ? "敵方全體"
                                        : "敵方目前目標"
                                    : effect.targetSide === "self"
                                      ? "自身"
                                      : effect.targetSide === "ally"
                                        ? "我方"
                                        : "未辨識"}
                                  ｜幅度來源：
                                  {effect.magnitudeSourceCharacterName ??
                                    "未能辨識"}
                                  ／{effect.magnitudeSourceSkillKey ?? "—"}
                                  ｜持續時間刷新：
                                  {effect.sourceCharacterName ??
                                    "敵人開場效果／未能辨識"}
                                  ／{effect.sourceSkillKey ?? "—"}
                                </small>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              );
            })()
          )}
          <h3>戰鬥紀錄</h3>
          <p className="strength-v2-muted">
            同一時間點的角色行動會共用相同倒數時間；行動紀錄依序顯示，但不會因前一名角色施放技能而額外消耗時間。點開紀錄可查看角色速度與行動間隔，確認時間差是否來自速度數值。
          </p>
          <div className="stack-sim-log-filters">
            <label>
              角色
              <select
                value={logCharacterFilter}
                onChange={(event) => setLogCharacterFilter(event.target.value)}
              >
                <option value="all">全部角色</option>
                {selectedCharacters.map((character, slot) =>
                  character ? (
                    <option key={character.id} value={character.id}>
                      位置 {slot + 1}｜{character.name}
                    </option>
                  ) : null,
                )}
              </select>
            </label>
            <label>
              技能
              <select
                value={logSkillFilter}
                onChange={(event) => setLogSkillFilter(event.target.value)}
              >
                <option value="all">全部技能</option>
                {Object.entries(skillLabels).map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              紀錄類型
              <select
                value={logTypeFilter}
                onChange={(event) => setLogTypeFilter(event.target.value)}
              >
                <option value="all">全部類型</option>
                <option value="character">角色行動</option>
                <option value="boss">BOSS 行動</option>
              </select>
            </label>
            <button
              type="button"
              onClick={() => {
                setLogCharacterFilter("all");
                setLogSkillFilter("all");
                setLogTypeFilter("all");
              }}
            >
              清除篩選
            </button>
          </div>
          <div className="stack-sim-battle-log">
            {[...simulationResult.battleLog]
              .map((entry, index) => ({ entry, index }))
              .filter(({ entry }) => {
                if (logTypeFilter !== "all" && entry.type !== logTypeFilter)
                  return false;
                if (entry.type === "character") {
                  if (
                    logCharacterFilter !== "all" &&
                    entry.characterId !== logCharacterFilter
                  )
                    return false;
                  if (
                    logSkillFilter !== "all" &&
                    entry.skillKey !== logSkillFilter
                  )
                    return false;
                } else if (
                  logCharacterFilter !== "all" ||
                  logSkillFilter !== "all"
                )
                  return false;
                return true;
              })
              .map(({ entry, index }) => (
                <button
                  type="button"
                  key={`${entry.type}-${entry.time}-${index}`}
                  className={`stack-sim-log-entry ${selectedLogIndex === index ? "is-selected" : ""}`}
                  onClick={() =>
                    setSelectedLogIndex(
                      selectedLogIndex === index ? null : index,
                    )
                  }
                >
                  <span>{Math.max(0, duration - entry.time).toFixed(2)}s</span>
                  {entry.type === "character" ? (
                    <>
                      <strong>
                        位置 {entry.slot + 1}｜{entry.characterName}
                      </strong>
                      <span>{skillLabels[entry.skillKey]}</span>
                      <span>
                        {Math.round(entry.effectiveDamage).toLocaleString()}{" "}
                        傷害
                      </span>
                      <small>
                        必殺值：{entry.ultimateGaugeBefore.toFixed(0)} →{" "}
                        {entry.ultimateGaugeAfter.toFixed(0)}
                      </small>
                      {entry.ultimateDecisionNote ? (
                        <small>{entry.ultimateDecisionNote}</small>
                      ) : null}
                      <small>
                        {(() => {
                          const buffs = entry.activeEffects
                            .filter((effect) => effect.targetSide !== "enemy")
                            .map((effect) => effect.name);
                          const debuffs = entry.activeEffects
                            .filter((effect) => effect.targetSide === "enemy")
                            .map((effect) => effect.name);
                          return `我方 BUFF：${buffs.length ? buffs.join("、") : "無"}｜敵方 DEBUFF：${debuffs.length ? debuffs.join("、") : "無"}`;
                        })()}
                      </small>
                    </>
                  ) : (
                    <>
                      <strong>BOSS</strong>
                      <span>
                        {entry.kind === "normal" ? "普通攻擊" : "必殺技"}
                      </span>
                      <span>
                        目標：
                        {entry.targetSlots.map((slot) => slot + 1).join("、") ||
                          "無"}
                      </span>
                      <small>
                        角色受擊回能：
                        {entry.gaugeGrantedToCharacters
                          .map(
                            (item) =>
                              `位置 ${item.slot + 1} +${item.amount.toFixed(0)}`,
                          )
                          .join("、") || "無"}
                      </small>
                    </>
                  )}
                </button>
              ))}
          </div>
          {selectedLogIndex !== null &&
            simulationResult.battleLog[selectedLogIndex] &&
            (() => {
              const entry = simulationResult.battleLog[selectedLogIndex];
              if (entry.type === "boss")
                return (
                  <div className="stack-sim-effect-detail">
                    <h3>BOSS 行動詳細資料</h3>
                    <div>
                      <strong>
                        {entry.kind === "normal" ? "普通攻擊" : "必殺技"}
                      </strong>
                      <span>
                        倒數時間：
                        {Math.max(0, duration - entry.time).toFixed(2)} 秒
                      </span>
                      <span>
                        目標位置：
                        {entry.targetSlots.map((slot) => slot + 1).join("、") ||
                          "無"}
                      </span>
                      <span>
                        必殺值：{entry.gaugeBefore.toFixed(0)} →{" "}
                        {entry.gaugeAfter.toFixed(0)}
                      </span>
                      <small>
                        角色獲得必殺值：
                        {entry.gaugeGrantedToCharacters
                          .map(
                            (item) => `位置 ${item.slot + 1} +${item.amount}`,
                          )
                          .join("、") || "無"}
                      </small>
                    </div>
                  </div>
                );
              return (
                <div className="stack-sim-effect-detail">
                  <h3>該次施放詳細資料</h3>
                  <div>
                    <strong>
                      位置 {entry.slot + 1}｜{entry.characterName}｜
                      {skillLabels[entry.skillKey]}
                    </strong>
                    <span>目標：{entry.enemyName ?? "無"}</span>
                    <span>
                      傷害：{Math.round(entry.effectiveDamage).toLocaleString()}
                      （原始{" "}
                      {Math.round(entry.requestedDamage).toLocaleString()}）
                    </span>
                    <span>
                      治療：{Math.round(entry.healing).toLocaleString()}
                    </span>
                    <span>
                      必殺值：{entry.ultimateGaugeBefore.toFixed(0)} →{" "}
                      {entry.ultimateGaugeAfter.toFixed(0)}
                    </span>
                    <span>
                      角色速度：{entry.characterSpeed.toFixed(2)}（行動間隔{" "}
                      {(335 / Math.max(1, entry.characterSpeed)).toFixed(2)}{" "}
                      秒）
                    </span>
                    {entry.ultimateDecisionNote ? (
                      <small>{entry.ultimateDecisionNote}</small>
                    ) : null}
                    <small>本次技能附帶效果</small>
                  </div>
                  {entry.appliedEffects.length === 0 ? (
                    <p>本次技能沒有附帶效果。</p>
                  ) : (
                    entry.appliedEffects.map((effect, index) => (
                      <div key={`cast-${effect.id}-${index}`}>
                        <strong>
                          {effect.originalText ||
                            effect.attribute ||
                            effect.category}
                        </strong>
                        <span>
                          {effect.action}｜{effect.magnitude}｜{effect.value}
                        </span>
                        <small>
                          對象：
                          {effect.targetSide === "enemy"
                            ? effect.targetEnemyId
                              ? `敵方｜${monsters.find((enemy) => enemy.id === effect.targetEnemyId)?.name ?? effect.targetEnemyId}`
                              : effect.range === "all"
                                ? "敵方全體"
                                : "敵方目前目標"
                            : effect.targetSide === "self"
                              ? "自身"
                              : effect.targetSide === "ally"
                                ? "我方"
                                : "未辨識"}
                        </small>
                      </div>
                    ))
                  )}
                  <small>本次施放後仍有效的效果</small>
                  {entry.activeEffects.length === 0 ? (
                    <p>當下沒有可記錄的增益／減益效果。</p>
                  ) : (
                    entry.activeEffects.map((effect, index) => (
                      <div key={`${effect.effectId}-${index}`}>
                        <strong>{effect.name}</strong>
                        <span>
                          {effect.action}｜{effect.magnitude}｜{effect.value}
                        </span>
                        <span>
                          剩餘：
                          {effect.remainingSeconds === null
                            ? "持續中"
                            : `${effect.remainingSeconds.toFixed(2)} 秒`}
                        </span>
                        <small>
                          對象：
                          {effect.targetSide === "enemy"
                            ? effect.targetEnemyId
                              ? `敵方｜${monsters.find((enemy) => enemy.id === effect.targetEnemyId)?.name ?? effect.targetEnemyId}`
                              : effect.range === "all"
                                ? "敵方全體"
                                : "敵方目前目標"
                            : effect.targetSide === "self"
                              ? "自身"
                              : effect.targetSide === "ally"
                                ? "我方"
                                : "未辨識"}
                          ｜幅度來源：
                          {effect.magnitudeSourceCharacterName ?? "未能辨識"}／
                          {effect.magnitudeSourceSkillKey ?? "未知技能"}
                          ｜持續時間刷新：
                          {effect.sourceCharacterName ?? "未能辨識"}／
                          {effect.sourceSkillKey ?? "未知技能"}
                        </small>
                      </div>
                    ))
                  )}
                </div>
              );
            })()}
          {simulationResult.warnings.length > 0 && (
            <div className="stack-sim-warnings">
              <h3>提醒</h3>
              {simulationResult.warnings.map((warning, index) => (
                <p key={index}>{warning}</p>
              ))}
            </div>
          )}
        </section>
      )}
    </main>
  );
}
