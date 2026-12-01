/**
 * 將時間數值轉成不經四捨五入的識別鍵。
 *
 * 搜尋邏輯以 EPSILON 判斷時間邊界，但快取鍵不能因此任意把不同時間
 * 四捨五入成同一個值；Number#toString 會提供可往返還原的最短表示。
 * 將 -0 正規化為 0，避免它們在數值語意相同時產生不同鍵。
 */
export function toExactTimeKey(value: number): string {
  return String(Object.is(value, -0) ? 0 : value);
}
