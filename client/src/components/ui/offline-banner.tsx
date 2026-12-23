import { useEffect, useState } from 'react'
import { WifiOffIcon } from './icons'

export function OfflineBanner() {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine))

  useEffect(() => {
    const handleOnline = () => setOnline(true)
    const handleOffline = () => setOnline(false)
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [])

  if (online) return null

  return (
    <div
      role="alert"
      aria-live="assertive"
      className="flex items-center gap-2.5 border-b border-[#fcd34d] bg-[#fef3c7] px-4 py-2.5 text-sm font-semibold text-[#92400e]"
    >
      <WifiOffIcon size={18} className="shrink-0" />
      <span>
        No internet connection. Reconnect before completing a sale or saving changes. Offline selling is not available.
      </span>
    </div>
  )
}
