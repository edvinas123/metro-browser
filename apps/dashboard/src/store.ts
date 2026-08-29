const KEY = "metro.apiKey";
export const getKey = (): string => localStorage.getItem(KEY) ?? "";
export const setKey = (k: string): void => localStorage.setItem(KEY, k);
export const clearKey = (): void => localStorage.removeItem(KEY);
