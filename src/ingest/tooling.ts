const TOOLING_NAME =
  /(?:^|[^a-z0-9])(?:mailpit|mailhog|mailcatcher|mailslurper|inbucket|playwright|selenium|cypress|chromedriver|geckodriver|adminer|pgadmin|phpmyadmin)(?:[^a-z0-9]|$)/i;

const DEV_TEST_PROFILES = new Set(["dev", "development", "test", "testing"]);

export interface ComposeToolingSighting {
  name: string;
  image: string;
  profiles: string[];
  overrideOnly: boolean;
  role: "service" | "datastore" | "queue" | "external";
}

export function isDevTestToolingService(sighting: ComposeToolingSighting): boolean {
  if (sighting.role === "datastore" || sighting.role === "queue") {
    return false;
  }
  if (TOOLING_NAME.test(sighting.name) || TOOLING_NAME.test(sighting.image)) {
    return true;
  }
  if (sighting.profiles.length > 0 && sighting.profiles.every((profile) => DEV_TEST_PROFILES.has(profile.toLowerCase()))) {
    return true;
  }
  return sighting.overrideOnly && sighting.role === "service";
}

export function hiddenToolingServiceNames(
  sightings: ComposeToolingSighting[],
  includeTooling: boolean,
): Set<string> {
  const hidden = new Set<string>();
  if (includeTooling) {
    return hidden;
  }
  const merged = new Map<string, ComposeToolingSighting>();
  for (const sighting of sightings) {
    const existing = merged.get(sighting.name);
    if (!existing) {
      merged.set(sighting.name, { ...sighting, profiles: [...sighting.profiles] });
      continue;
    }
    existing.overrideOnly = existing.overrideOnly && sighting.overrideOnly;
    existing.image = existing.image || sighting.image;
    existing.profiles = [...new Set([...existing.profiles, ...sighting.profiles])];
    if (existing.role === "service" && sighting.role !== "service") {
      existing.role = sighting.role;
    }
  }
  for (const sighting of merged.values()) {
    if (isDevTestToolingService(sighting)) {
      hidden.add(sighting.name);
    }
  }
  return hidden;
}
