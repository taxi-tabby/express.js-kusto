import { Request, Response } from 'express';

export default [
    (_req: Request, res: Response) => {
        res.status(401).json({ guard: 'admin' });
    },
];
