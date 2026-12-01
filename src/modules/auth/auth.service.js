import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { env } from '../../config/env.js'
import { ApiError } from '../../lib/api-error.js'

export function toPublicUser(user) {
  const { passwordHash, ...publicUser } = user
  return publicUser
}

const signStaff = (user) => jwt.sign({ sub: user.id, role: user.role }, env.jwtSecret, { audience: 'staff', expiresIn: env.jwtExpiresIn })

export function createAuthService({ userRepository }) {
  return {
    async login({ email, password }) {
      const user = await userRepository.findByEmail(email)
      if (!user || !user.isActive) {
        throw ApiError.unauthorized('Invalid email or password')
      }

      const passwordMatches = await bcrypt.compare(password, user.passwordHash)
      if (!passwordMatches) {
        throw ApiError.unauthorized('Invalid email or password')
      }

      return { token: signStaff(user), user: toPublicUser(user) }
    },

    /** A fresh token for someone already signed in (requireAuth checked them: valid token, active). */
    renew(actor) {
      return { token: signStaff(actor) }
    },
  }
}
