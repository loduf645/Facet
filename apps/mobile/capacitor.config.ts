import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "app.facet.modeler",
  appName: "Facet",
  webDir: "dist",
  android: { allowMixedContent: false },
  backgroundColor: "#14161a",
};

export default config;
