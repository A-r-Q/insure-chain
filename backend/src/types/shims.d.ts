declare module 'json-stringify-deterministic' {
  export default function stringify(obj: unknown): string;
}

declare module 'sort-keys-recursive' {
  export default function sortKeysRecursive<T>(input: T): T;
}
