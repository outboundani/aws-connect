/**
 * Extracts the Connect instance id from an instance ARN
 * (`arn:aws:connect:<region>:<account>:instance/<id>`). Returns `undefined`
 * when the ARN is missing or does not contain an `instance/` segment.
 */
export function instanceIdFromArn(instanceArn: string | undefined): string | undefined {
  if (!instanceArn) {
    return undefined;
  }
  const marker = "instance/";
  const index = instanceArn.lastIndexOf(marker);
  if (index === -1) {
    return undefined;
  }
  const id = instanceArn.slice(index + marker.length).trim();
  return id || undefined;
}
