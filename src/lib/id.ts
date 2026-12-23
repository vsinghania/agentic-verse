import { v7 } from 'uuid';

export class Id {
  static generate(): string {
    return v7();
  }
}
