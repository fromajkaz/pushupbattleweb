export type PendingRepEvent = {
  event_id: string
  room_code: string
  player_id: string
  match_id: string
  client_occurred_at: string
  enqueued_at: number
}

const DATABASE_NAME = 'push-battle-v52'
const DATABASE_VERSION = 1
const STORE_NAME = 'pending_reps'

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB недоступна в этом браузере.'))
  }

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION)
    request.onupgradeneeded = () => {
      const database = request.result
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, { keyPath: 'event_id' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('Не удалось открыть IndexedDB.'))
    request.onblocked = () => reject(new Error('IndexedDB заблокирована другой вкладкой.'))
  })
}

export async function enqueuePendingRep(event: Omit<PendingRepEvent, 'enqueued_at'>): Promise<void> {
  const database = await openDatabase()
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite')
    transaction.objectStore(STORE_NAME).put({ ...event, enqueued_at: Date.now() } satisfies PendingRepEvent)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error ?? new Error('Не удалось сохранить повторение.'))
    transaction.onabort = () => reject(transaction.error ?? new Error('Сохранение повторения отменено.'))
  }).finally(() => database.close())
}

export async function listPendingReps(roomCode: string, playerId: string): Promise<PendingRepEvent[]> {
  const database = await openDatabase()
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readonly')
    const request = transaction.objectStore(STORE_NAME).getAll()
    let result: PendingRepEvent[] = []
    request.onsuccess = () => {
      result = (request.result as PendingRepEvent[])
        .filter((event) => event.room_code === roomCode && event.player_id === playerId)
        .sort((a, b) => a.enqueued_at - b.enqueued_at)
    }
    transaction.oncomplete = () => {
      database.close()
      resolve(result)
    }
    transaction.onerror = () => {
      database.close()
      reject(transaction.error ?? new Error('Не удалось прочитать очередь повторений.'))
    }
    transaction.onabort = () => {
      database.close()
      reject(transaction.error ?? new Error('Чтение очереди повторений отменено.'))
    }
  })
}

export async function removePendingRep(eventId: string): Promise<void> {
  const database = await openDatabase()
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite')
    transaction.objectStore(STORE_NAME).delete(eventId)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error ?? new Error('Не удалось удалить подтверждённое повторение.'))
    transaction.onabort = () => reject(transaction.error ?? new Error('Удаление повторения отменено.'))
  }).finally(() => database.close())
}
