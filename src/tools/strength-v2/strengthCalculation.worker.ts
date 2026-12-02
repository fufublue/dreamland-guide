import { calculateCharacterStats } from "./calculations/characterStats";
import { calculateCharacterDamage } from "./calculations/characterDamage";
import type { EngineCharacter } from "../../engine/types/character";
import type {
  CharacterCombatStats,
  CharacterFilterSettings,
  HangingTraitDamageBonus,
  MaximumModeEnvironment,
  SkillLevelType,
  StrengthEnemySettings,
  TalentNodeSelection,
  WeaponQuality,
  AccessoryQuality,
  AutoApplyWandEffects,
} from "./types";
import type { StrengthBaseDataV2 } from "./data/strengthBaseAdapter";

type EnemySelectionItem = {
  key: number;
  enemy: StrengthEnemySettings | null;
};

type CalculationSnapshot = {
  filters: CharacterFilterSettings;
  calculationMode: "coefficient" | "selfEffects" | "maximum";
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
};

type CalculationRequest = {
  characters: EngineCharacter[];
  strengthBaseData: StrengthBaseDataV2;
  snapshot: CalculationSnapshot;
};

type CalculatedCharacterItem = {
  character: EngineCharacter;
} & ReturnType<typeof calculateCharacterStats> & {
  damage: ReturnType<typeof calculateCharacterDamage>;
};

type WorkerResponse =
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
      historyCompactionMs: number;
      historyCompactionCalls: number;
      historyCompactionFastPathHits: number;
      historyCompactionCacheHits: number;
      historyCompactionCacheMisses: number;
      historyCompactionCacheKeyBuildMs: number;
      historyCompactionResolveCalls: number;
      effectStateKeyBuildMs: number;
      memoStateKeyBuildMs: number;
      memoLookupMs: number;
      candidateGenerationMs: number;
      scheduledSkillResultCalculations: number;
      scheduledNormalAttackCalculations: number;
      healingResultReuses: number;
      healingFallbackCalculations: number;
      damageCacheHits: number;
      damageCacheMisses: number;
      healingCacheHits: number;
      healingCacheMisses: number;
      depthStats: string;
    }
  | { type: "character-error"; characterName: string; message: string }
  | { type: "paused" }
  | { type: "resumed" }
  | { type: "complete" };

type WorkerCommand =
  | { type: "start"; request: CalculationRequest }
  | { type: "pause" }
  | { type: "resume" };

type WorkerScope = {
  onmessage: ((event: MessageEvent<WorkerCommand>) => void) | null;
  postMessage: (message: WorkerResponse) => void;
};

const workerScope = self as unknown as WorkerScope;
let paused = false;

function waitWhilePaused(): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (!paused) resolve();
      else setTimeout(check, 50);
    };
    check();
  });
}

async function runCalculation(request: CalculationRequest): Promise<void> {
  const { characters, strengthBaseData, snapshot } = request;

  const enemies = snapshot.enemySelections.flatMap((item) =>
    item.enemy ? [{ ...item.enemy, id: String(item.key) }] : [],
  );

  const batch: CalculatedCharacterItem[] = [];

  for (let index = 0; index < characters.length; index += 1) {
    await waitWhilePaused();
    const character = characters[index];
    workerScope.postMessage({
      type: "character-start",
      characterName: character.name,
      completed: index,
      total: characters.length,
    });

    try {
      // UR 使用目前選擇的天賦節點，SSR 以下固定使用天賦 6。
      const selectedTalentNode: TalentNodeSelection =
        character.rarity === "UR"
          ? (snapshot.talentNode as TalentNodeSelection)
          : 6;

      const result = calculateCharacterStats(
        character,
        strengthBaseData,
        snapshot.weaponQuality,
        selectedTalentNode,
        "same",
        "UR",
        snapshot.accessoryQuality,
        snapshot.hangingTraitDamageBonus,
        snapshot.autoApplyWandEffects,
      );

      // 只有 UR 使用目前選擇的技能等級。
      const selectedSkillLevel: SkillLevelType =
        character.rarity === "UR" ? snapshot.skillLevel : "max";

      const damage = calculateCharacterDamage({
        character,
        normalAttackLevel: selectedSkillLevel,
        skillLevel: selectedSkillLevel,
        selectedNode: selectedTalentNode,
        stats: {
          ...result.stats,
          attributeBoost: result.additionalStats.attributeBoost ?? null,
          attributeResistance:
            result.additionalStats.attributeResistance ?? null,
          abnormalResistance: result.additionalStats.abnormalResistance ?? null,
          criticalDamageResistance:
            result.additionalStats.criticalDamageResistance ?? null,
          criticalResistance:
            result.additionalStats.criticalResistance ?? null,
        } satisfies CharacterCombatStats,
        enemies,
        elementRelation: "advantage",
        mode: snapshot.calculationMode,
        environment: snapshot.environmentEffects,
        weaponDamageBonus: result.weaponDamageBonus,
        hangingTraitDamageBonus: result.hangingTraitDamageBonus,
        hangingTraitHealingBonus: result.hangingTraitHealingBonus,
        treatSelfHpConditionAsMet: snapshot.treatSelfHpConditionAsMet,
        scheduleSettings: {
          remainingSeconds: snapshot.remainingSeconds,
          ultimateUses: snapshot.ultimateUses,
          onSearchProgress: (progress) => {
            workerScope.postMessage({
              type: "schedule-progress",
              characterName: character.name,
              ...progress,
            });
          },
        },
      });

      batch.push({
        character,
        ...result,
        damage,
      });
    } catch (error) {
      workerScope.postMessage({
        type: "character-error",
        characterName: character.name,
        message: error instanceof Error ? error.message : "未知計算錯誤",
      });
    }

    // 分批回傳結果，讓頁面能逐步顯示排行，不必等全部角色算完。
    if (batch.length >= 2 || index === characters.length - 1) {
      if (batch.length > 0) {
        workerScope.postMessage({
          type: "results",
          results: batch.splice(0, batch.length),
        });
      }
    }

    workerScope.postMessage({
      type: "progress",
      completed: index + 1,
      total: characters.length,
    });

    // 讓 Worker 有機會接收暫停／繼續訊息；暫停會在目前角色完成後生效。
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await waitWhilePaused();
  }

  workerScope.postMessage({ type: "complete" });
}

workerScope.onmessage = (event) => {
  const command = event.data;
  if (command.type === "pause") {
    paused = true;
    workerScope.postMessage({ type: "paused" });
  } else if (command.type === "resume") {
    paused = false;
    workerScope.postMessage({ type: "resumed" });
  } else {
    paused = false;
    void runCalculation(command.request);
  }
};
