export interface DatabaseReadiness {
  checkReadiness(): Promise<boolean>;
}
