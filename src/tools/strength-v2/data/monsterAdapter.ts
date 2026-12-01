
import type { MonsterData, DefenseLevel } from '../../../enemies/monsterTypes'
import type {
    StrengthEnemyKind,
    NullableNumber,
    EnemyDefenseLevel,
} from '../types'

// ======================================================
// 敵人資料轉換後的型別
// ======================================================

export type AdaptedMonsterData = Omit<MonsterData, 'physicalDefenseType' | 'magicDefenseType'> & {
    kind: StrengthEnemyKind
    maxHp: NullableNumber
    physicalDefenseType: EnemyDefenseLevel
    magicDefenseType: EnemyDefenseLevel
}

// ======================================================
// 敵人 HP 預設值
// ======================================================

const MONSTER_DEFAULT_HP = {
    boss: null,
    minion: 2344,
    bossMinion: 200000,
} satisfies Record<StrengthEnemyKind, NullableNumber>

// ======================================================
// 防禦程度確認
// ======================================================

function adaptDefenseLevel(value: DefenseLevel | ''): EnemyDefenseLevel {
    switch (value) {
        case '低':
        case '平均':
        case '高':
            return value

        default:
            throw new Error(`未知的敵人防禦程度：${value || '空白'}`)
    }
}

// ======================================================
// 將原始敵人資料轉換成計算器使用的資料
// ======================================================

export function adaptMonsterData(
    monsters: MonsterData[],
): AdaptedMonsterData[] {
    return monsters.map((monster) => {
        let kind: StrengthEnemyKind

        switch (monster.monsterType) {
            case 'BOSS':
                kind = 'boss'
                break

            case '小怪':
                kind = 'minion'
                break

            case 'BOSS小怪':
                kind = 'bossMinion'
                break

            default:
                throw new Error(
                    `敵人「${monster.name}」的類型尚未確認。`,
                )
        }

        return {
            ...monster,
            kind,
            maxHp: MONSTER_DEFAULT_HP[kind],
            physicalDefenseType: adaptDefenseLevel(
                monster.physicalDefenseType.value,
            ),
            magicDefenseType: adaptDefenseLevel(
                monster.magicDefenseType.value,
            ),
        }
    })
}
