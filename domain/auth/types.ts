export interface AuthenticatedUser {
  authMethod?: "password" | "sso";
  isAdmin: boolean;
  id: string;
  email: string;
  displayName: string;
}
