/** A set that forgets its oldest entries past `cap`, so a long run's bookkeeping cannot grow without bound. */
export class BoundedSet<T> {
  private readonly items = new Set<T>()
  constructor(private readonly cap: number) {}
  add(item: T): void {
    this.items.delete(item)
    this.items.add(item)
    if (this.items.size > this.cap) this.items.delete(this.items.values().next().value as T)
  }
  has(item: T): boolean {
    return this.items.has(item)
  }
  get size(): number {
    return this.items.size
  }
}
