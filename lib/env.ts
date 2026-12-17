// Containers are configured through the environment; fail by name when something is missing.
export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}
