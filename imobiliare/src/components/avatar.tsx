import Image from "next/image";

export function Avatar({ name, url = "", large = false }: { name: string; url?: string; large?: boolean }) {
  return <span className={`avatar ${large ? "avatar-large" : ""}`}>
    {url ? <Image src={url} alt={`${name}'s profile photo`} width={large ? 88 : 36} height={large ? 88 : 36} unoptimized /> : name.slice(0, 1).toUpperCase()}
  </span>;
}
