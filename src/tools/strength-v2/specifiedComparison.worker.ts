import { calculateCharacterStats } from "./calculations/characterStats";
import { calculateCharacterDamage } from "./calculations/characterDamage";
import type { EngineCharacter } from "../../engine/types/character";
import type {
  AccessoryQuality,
  HangingTraitDamageBonus,
  MaximumModeEnvironment,
  SkillLevelType,
  StrengthCalculationMode,
  StrengthEnemySettings,
  TalentNodeSelection,
  WeaponQuality,
} from "./types";
import type { StrengthBaseDataV2 } from "./data/strengthBaseAdapter";

type SideSettings = {
  characterId: string;
  mode: StrengthCalculationMode;
  skillLevel: SkillLevelType;
  talentNode: number;
  weaponQuality: WeaponQuality;
  hangingTraitDamageBonus: HangingTraitDamageBonus;
  autoApplyWandEffects: boolean;
  treatSelfHpConditionAsMet: boolean;
  remainingSeconds: number;
  ultimateUses: number | null;
  skill1PreCastSeconds: number | null;
  skill2PreCastSeconds: number | null;
  environment: MaximumModeEnvironment;
};

type SideKey = "left" | "right";
type Request = {
  characters: EngineCharacter[];
  strengthBaseData: StrengthBaseDataV2;
  enemies: StrengthEnemySettings[];
  sides: Record<SideKey, SideSettings>;
};
type SideResult = {
  character: EngineCharacter;
  skillLevel: SkillLevelType;
  stats: ReturnType<typeof calculateCharacterStats>;
  damage: ReturnType<typeof calculateCharacterDamage>;
  remainingSeconds: number;
};
type Response =
  | { type: "result"; results: { left: SideResult; right: SideResult } }
  | { type: "error"; message: string };

type WorkerScope = {
  onmessage: ((event: MessageEvent<Request>) => void) | null;
  postMessage: (message: Response) => void;
};

const scope = self as unknown as WorkerScope;

function calculateSide(
  settings: SideSettings,
  characters: EngineCharacter[],
  strengthBaseData: StrengthBaseDataV2,
  enemies: StrengthEnemySettings[],
): SideResult {
  const character = characters.find((item) => item.id === settings.characterId);
  if (!character) throw new Error("請先為左右兩側選擇角色。");

  const selectedNode: TalentNodeSelection = (
    character.rarity === "UR" ? settings.talentNode : 6
  ) as TalentNodeSelection;
  const stats = calculateCharacterStats(
    character,
    strengthBaseData,
    settings.weaponQuality,
    selectedNode,
    "same",
    "UR",
    "rainbow" as AccessoryQuality,
    settings.hangingTraitDamageBonus,
    settings.autoApplyWandEffects,
  );
  const selectedSkillLevel: SkillLevelType =
    character.rarity === "UR" ? settings.skillLevel : "max";
  const damage = calculateCharacterDamage({
    character,
    normalAttackLevel: selectedSkillLevel,
    skillLevel: selectedSkillLevel,
    selectedNode,
    stats: {
      ...stats.stats,
      attributeBoost: stats.additionalStats.attributeBoost ?? null,
      attributeResistance: stats.additionalStats.attributeResistance ?? null,
      abnormalResistance: stats.additionalStats.abnormalResistance ?? null,
      criticalDamageResistance: stats.additionalStats.criticalDamageResistance ?? null,
      criticalResistance: stats.additionalStats.criticalResistance ?? null,
    },
    enemies,
    elementRelation: "advantage",
    mode: settings.mode,
    environment: settings.environment,
    weaponDamageBonus: stats.weaponDamageBonus,
    hangingTraitDamageBonus: stats.hangingTraitDamageBonus,
    hangingTraitHealingBonus: stats.hangingTraitHealingBonus,
    treatSelfHpConditionAsMet: settings.treatSelfHpConditionAsMet,
    scheduleSettings: {
      remainingSeconds: settings.remainingSeconds,
      ultimateUses: settings.ultimateUses,
      initialSkill1CooldownElapsedSeconds:
        settings.skill1PreCastSeconds === null
          ? null
          : Math.max(0, Math.round(settings.skill1PreCastSeconds - settings.remainingSeconds)),
      initialSkill2CooldownElapsedSeconds:
        settings.skill2PreCastSeconds === null
          ? null
          : Math.max(0, Math.round(settings.skill2PreCastSeconds - settings.remainingSeconds)),
    },
  });

  return {
    character,
    skillLevel: selectedSkillLevel,
    stats,
    damage,
    remainingSeconds: settings.remainingSeconds,
  };
}

scope.onmessage = (event) => {
  try {
    const { characters, strengthBaseData, enemies, sides } = event.data;
    // 左右兩側仍使用原本相同的共用計算函式；只將運算移出 UI 主執行緒。
    const left = calculateSide(sides.left, characters, strengthBaseData, enemies);
    const right = calculateSide(sides.right, characters, strengthBaseData, enemies);
    scope.postMessage({ type: "result", results: { left, right } });
  } catch (error) {
    scope.postMessage({
      type: "error",
      message: error instanceof Error ? error.message : "計算失敗",
    });
  }
};
