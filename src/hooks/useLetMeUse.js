import { useState, useEffect, useCallback, useRef } from 'react'
import { whenSdkReady } from '../utils/letMeUseSdk.js'

// Shared LetMeUse login wall (ported from RePic). Provides the JWT used to upload to
// the user's pokkit account. The SDK is loaded by the <script> in index.html as
// window.letmeuse.
const STORAGE_KEY_USER = 'revid-letmeuse-user'
const STORAGE_KEY_TOKEN = 'revid-letmeuse-token'

function loadCachedAuth() {
  try {
    const userStr = localStorage.getItem(STORAGE_KEY_USER)
    const token = localStorage.getItem(STORAGE_KEY_TOKEN)
    if (userStr && token) return { user: JSON.parse(userStr), token }
  } catch {
    // ignore corrupted cache
  }
  return { user: null, token: null }
}

function persistAuth(user, token) {
  try {
    if (user && token) {
      localStorage.setItem(STORAGE_KEY_USER, JSON.stringify(user))
      localStorage.setItem(STORAGE_KEY_TOKEN, token)
    } else {
      localStorage.removeItem(STORAGE_KEY_USER)
      localStorage.removeItem(STORAGE_KEY_TOKEN)
    }
  } catch {
    // localStorage may be full or disabled
  }
}

export function useLetMeUse() {
  const cached = loadCachedAuth()
  const [user, setUser] = useState(cached.user)
  const [token, setToken] = useState(cached.token)
  const [isLoading, setIsLoading] = useState(true)
  const sdkInitialized = useRef(false)

  useEffect(() => {
    let unsubscribe

    const init = (sdk) => {
      setUser(sdk.user)
      setToken(sdk.getToken())
      persistAuth(sdk.user, sdk.getToken())
      setIsLoading(false)
      sdkInitialized.current = true

      unsubscribe = sdk.onAuthChange((newUser) => {
        if (!newUser) {
          if (sdkInitialized.current) {
            setUser(null)
            setToken(null)
            persistAuth(null, null)
          }
          return
        }
        const newToken = sdk.getToken()
        setUser(newUser)
        setToken(newToken)
        persistAuth(newUser, newToken)
      })
    }

    // The script is async, so it may land before or long after this runs.
    const stopWaiting = whenSdkReady({
      getSdk: () => window.letmeuse,
      script: document.querySelector('script[src*="/letmeuse.js"]'),
      onReady: init,
      onGiveUp: () => setIsLoading(false) // not here after 5 s — show as guest meanwhile
    })
    return () => {
      stopWaiting()
      if (unsubscribe) unsubscribe()
    }
  }, [])

  const login = useCallback(() => { window.letmeuse?.login() }, [])
  const logout = useCallback(() => {
    window.letmeuse?.logout()
    setUser(null)
    setToken(null)
    persistAuth(null, null)
  }, [])

  const isAuthenticated = !!user && !!token

  return { user, token, isLoading, isAuthenticated, login, logout }
}
