import request from 'supertest';
import { createApp } from '../app';
import { makeBranch, makeUser } from './fixtures';

const app = createApp();

describe('username accounts', () => {
  test('create, log in, rename and reject duplicates without any email', async () => {
    const branch = await makeBranch();
    const { token } = await makeUser('admin');
    const username = `Nong${Date.now()}`;
    const create = (body: object) =>
      request(app)
        .post('/api/users')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'น้อง', password: 'Password123!', role: 'staff', branchIds: [branch._id.toString()], ...body });
    const login = (body: object) => request(app).post('/api/auth/login').send({ password: 'Password123!', ...body });

    const created = await create({ username });
    expect(created.status).toBe(201);
    expect(created.body.item.username).toBe(username.toLowerCase());

    expect((await create({ username: username.toUpperCase() })).status).toBe(409);
    expect((await create({ username: 'has space' })).status).toBe(400);

    expect((await login({ username })).status).toBe(200);
    expect((await login({ email: username })).status).toBe(200); // page loaded before the change
    expect((await login({})).status).toBe(400);

    const rename = (name: string) =>
      request(app).patch(`/api/users/${created.body.item.id}`).set('Authorization', `Bearer ${token}`).send({ username: name });
    expect((await rename(username)).status).toBe(200); // keeping one's own name is not a duplicate
    expect((await rename(`${username}x`)).status).toBe(200);
    expect((await login({ username })).status).toBe(401);
    expect((await login({ username: `${username}x` })).status).toBe(200);
  });

  test('accounts that were created with an email still log in with it', async () => {
    const { user } = await makeUser('staff');
    const res = await request(app).post('/api/auth/login').send({ username: user.email, password: 'Password123!' });
    expect(res.status).toBe(200);
  });
});
