export const socialProviderNames = ["google", "apple", "facebook"] as const;
export type SocialProvider = typeof socialProviderNames[number];
export const socialProviderLabels: Record<SocialProvider, string> = {
  google: "Google", apple: "Apple", facebook: "Facebook",
};
