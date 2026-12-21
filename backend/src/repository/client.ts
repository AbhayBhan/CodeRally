import { MongoClient } from 'mongodb'
import { env } from '../config.ts'

export const mongo = new MongoClient(env.MONGODB_URI, { serverSelectionTimeoutMS: 8000 })
export const db = mongo.db(env.MONGODB_DB)
