export type PendingRepEvent = {
  eventId: string
  roomCode: string
  matchId: string
  playerId: string
  clientOccurredAt: string
}

const DATABASE_NAME = 'push-battle-rep-outbox'
const DATABASE_VERSION = 1
const STORE_NAME = 'rep-events'
const ROOM_INDEX = 'room-code'

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('Local queue storage is unavailable in this browser.'))
      return
    }

    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION)
    request.onupgradeneeded = () => {
      const database = request.result
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        const store = database.createObjectStore(STORE_NAME, { keyPath: 'eventId' })
        store.createIndex(ROOM_INDEX, 'roomCode', { unique: false })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('Could not open the local queue.'))
    request.onblocked = () => reject(new Error('Close the other PUSH BATTLE tab and try again.'))
  })
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error || new Error('Local queue operation was cancelled.'))
    transaction.onerror = () => reject(transaction.error || new Error('Could not update the local queue.'))
  })
}

export async function enqueueRepEvent(event: PendingRepEvent): Promise<void> {
  const database = await openDatabase()
  try {
    const transaction = database.transaction(STORE_NAME, 'readwrite', { durability: 'strict' })
    transaction.objectStore(STORE_NAME).add(event)
    await transactionDone(transaction)
  } finally {
    database.close()
  }
}

export async function getRepEventsForRoom(roomCode: string): Promise<PendingRepEvent[]> {
  const database = await openDatabase()
  try {
    const transaction = database.transaction(STORE_NAME, 'readonly')
    const request = transaction.objectStore(STORE_NAME).index(ROOM_INDEX).getAll(IDBKeyRange.only(roomCode))
    const done = transactionDone(transaction)
    const events = await new Promise<PendingRepEvent[]>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as PendingRepEvent[])
      request.onerror = () => reject(request.error || new Error('Could not read the rep queue.'))
    })
    await done
    return events.sort((left, right) => left.clientOccurredAt.localeCompare(right.clientOccurredAt))
  } finally {
    database.close()
  }
}

export async function removeRepEvent(eventId: string): Promise<void> {
  const database = await openDatabase()
  try {
    const transaction = database.transaction(STORE_NAME, 'readwrite')
    transaction.objectStore(STORE_NAME).delete(eventId)
    await transactionDone(transaction)
  } finally {
    database.close()
  }
}

export async function clearRepEventsForRoom(roomCode: string, keepMatchId?: string): Promise<void> {
  const events = (await getRepEventsForRoom(roomCode)).filter((event) => !keepMatchId || event.matchId !== keepMatchId)
  const database = await openDatabase()
  try {
    const transaction = database.transaction(STORE_NAME, 'readwrite')
    const store = transaction.objectStore(STORE_NAME)
    for (const event of events) store.delete(event.eventId)
    await transactionDone(transaction)
  } finally {
    database.close()
  }
}
