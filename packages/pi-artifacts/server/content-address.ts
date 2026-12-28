function hostLabel(artifactId: string): string {
  return Buffer.from(artifactId, "base64url").toString("hex");
}

export function openContentAddress(contentUrl: string) {
  const domain = /^https:\/\/\*\.(?<domain>.+)$/u.exec(contentUrl)?.groups?.domain;

  if (domain === undefined) {
    const { origin, pathname } = new URL(contentUrl);

    return {
      base: pathname,
      source: origin,
      separate: false,
      urlFor: (_artifactId: string): string => contentUrl,
      serves: (requested: string): boolean => requested === origin,
      servesArtifact: (requested: string, _artifactId: string): boolean => requested === origin,
    };
  }

  const urlFor = (artifactId: string): string => `https://${hostLabel(artifactId)}.${domain}`;

  return {
    base: "",
    source: contentUrl,
    separate: true,
    urlFor,
    serves: (requested: string): boolean =>
      /^https:\/\/[\da-f]{32}\.(?<domain>.+)$/u.exec(requested)?.groups?.domain === domain,
    servesArtifact: (requested: string, artifactId: string): boolean =>
      requested === urlFor(artifactId),
  };
}
