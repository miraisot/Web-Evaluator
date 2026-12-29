/**
 * The school's logo ("logo", with the name) or only its mark ("icon"). Both
 * colourings are on the page and index.css shows the one for the theme, so
 * switching never waits for a picture, not even without a connection.
 */
export default function Logo({ kind = 'logo', alt = '', height, className = '' }: {
  kind?: 'logo' | 'icon'; alt?: string; height: number; className?: string
}) {
  return (
    <>
      <img src={`/mirai-${kind}.svg`} alt={alt} style={{ height }} className={`only-dark w-auto ${className}`} />
      <img src={`/mirai-${kind}-light.svg`} alt={alt} style={{ height }} className={`only-light w-auto ${className}`} />
    </>
  )
}
