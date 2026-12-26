export type ReadonlyDto<T> = T extends object ? { readonly [K in keyof T]: ReadonlyDto<T[K]> } : T;
